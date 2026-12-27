package app.human.social;

import android.annotation.SuppressLint;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.core.app.ServiceCompat;
import com.getcapacitor.Logger;
import java.util.ArrayDeque;
import java.util.Deque;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Sends what someone typed under a message notification. Messages are encrypted with keys that only
 * the web app has, in the web view's own storage, so a small page of it (web/reply.html) does the
 * sending in a web view nobody sees. That works whether or not the app is open.
 */
public class ReplyService extends Service {

    private record Reply(Chats.Chat chat, String text) {}

    private static final int NOTIFICATION = 7006;
    /** A slow phone on a slow network needs a while to open the page. */
    private static final long GIVE_UP_MS = 60_000;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Deque<Reply> waiting = new ArrayDeque<>();
    private final Runnable giveUp = this::failAll;
    private WebView page;
    private int lastStart;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        lastStart = startId;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION, KeepAliveService.quiet(this, getString(R.string.reply_sending)).build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } catch (RuntimeException e) {
            // It usually still gets sent in the seconds Android leaves a service like this.
            Logger.error("Couldn't send a reply in the foreground", e);
        }
        Chats.Chat chat = Chats.Chat.from(intent);
        String text = Chats.textOf(intent);
        if (chat != null && !text.isEmpty()) {
            synchronized (waiting) {
                waiting.add(new Reply(chat, text));
            }
        } else if (chat != null) {
            Chats.show(this, chat); // nothing typed: put the notification back as it was
        }
        if (isEmpty()) finishIfDone();
        else if (page == null) open();
        main.removeCallbacks(giveUp);
        main.postDelayed(giveUp, GIVE_UP_MS);
        return START_NOT_STICKY;
    }

    private boolean isEmpty() {
        synchronized (waiting) {
            return waiting.isEmpty();
        }
    }

    @SuppressLint({ "SetJavaScriptEnabled", "JavascriptInterface" })
    private void open() {
        String server = HumanAppPlugin.savedUrl(this);
        if (server == null) {
            failAll();
            return;
        }
        try {
            page = new WebView(this);
        } catch (RuntimeException e) {
            // Android is just updating its web view.
            Logger.error("Couldn't open the page that sends replies", e);
            failAll();
            return;
        }
        WebSettings settings = page.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        page.addJavascriptInterface(new Phone(), "HumanReply");
        page.setWebViewClient(
            new WebViewClient() {
                /** Only our own page may see what's to be sent. */
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return true;
                }

                @Override
                public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                    if (request.isForMainFrame()) main.post(giveUp);
                }

                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    main.post(giveUp);
                    return true;
                }
            }
        );
        page.loadUrl(server + "/reply.html");
    }

    /** What the page can ask for. Android calls these on a thread of their own. */
    private class Phone {

        /** The next reply to send, { chat, text }, or "" when there are no more. */
        @JavascriptInterface
        public String next() {
            Reply reply;
            synchronized (waiting) {
                reply = waiting.peek();
            }
            if (reply == null) return "";
            try {
                return new JSONObject().put("chat", reply.chat().id()).put("text", reply.text()).toString();
            } catch (JSONException e) {
                return "";
            }
        }

        /** The one that next() gave was sent, or couldn't be. */
        @JavascriptInterface
        public void done(boolean sent) {
            Reply reply;
            synchronized (waiting) {
                reply = waiting.poll();
            }
            if (reply != null) main.post(() -> tell(reply, sent));
        }

        @JavascriptInterface
        public void finished() {
            main.post(ReplyService.this::finishIfDone);
        }
    }

    private void tell(Reply reply, boolean sent) {
        if (sent) Chats.sent(this, reply.chat());
        else Chats.notSent(this, reply.chat(), reply.text());
    }

    private void failAll() {
        while (true) {
            Reply reply;
            synchronized (waiting) {
                reply = waiting.poll();
            }
            if (reply == null) break;
            tell(reply, false);
        }
        finishIfDone();
    }

    /** Another reply may have come in just as the page thought it was done: then the page starts over. */
    private void finishIfDone() {
        closePage();
        if (isEmpty()) stopSelf(lastStart);
        else open();
    }

    private void closePage() {
        if (page == null) return;
        page.removeJavascriptInterface("HumanReply");
        page.destroy();
        page = null;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        failAll();
    }

    @Override
    public void onDestroy() {
        main.removeCallbacks(giveUp);
        closePage();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
