package app.human.social;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.database.Cursor;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.OpenableColumns;
import android.provider.Settings;
import androidx.core.content.IntentCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * What the page needs from the phone while it isn't on screen: ringing, keeping a call or an
 * upload going, and staying connected. It also hands over what other apps share to Human.
 *
 * JavaScript: web/src/lib/phone.js. Events: "callAction" ({ action, id, ... }), "sound" ({ now, outputs }) and "share"
 * ({ text, files: [{ uri, name, type, size }] }).
 */
@CapacitorPlugin(name = "HumanPhone")
public class HumanPhonePlugin extends Plugin {

    private static final int MAX_FILES = 10;
    private static final String DONE = "upload-done";

    private static HumanPhonePlugin running;
    /** An answer tapped before the page was there. */
    private static JSObject waiting;

    private CallSound sound;

    @Override
    public void load() {
        synchronized (HumanPhonePlugin.class) {
            running = this;
            if (waiting != null) notifyListeners("callAction", waiting, true);
            waiting = null;
        }
        takeShare(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        takeShare(intent);
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (HumanPhonePlugin.class) {
            if (running == this) running = null;
        }
        endSound();
        stop(KeepAliveService.Call.class);
        stop(KeepAliveService.Upload.class);
        // When only the page is being opened again, it takes this over.
        if (!getActivity().isChangingConfigurations()) stop(KeepAliveService.Standby.class);
        super.handleOnDestroy();
    }

    static synchronized boolean isRunning() {
        return running != null;
    }

    static synchronized void callAction(String action, Rings.Ring ring) {
        JSObject data = new JSObject();
        data.put("action", action);
        if (ring != null) {
            data.put("id", ring.id());
            data.put("conversation", ring.conversation());
            data.put("name", ring.name());
            data.put("video", ring.video());
            data.put("group", ring.group());
        }
        if (running != null) running.notifyListeners("callAction", data, true);
        else if (action.equals("answer")) waiting = data;
    }

    /* ---------- calls ---------- */

    /** Rings while the app isn't on screen. */
    @PluginMethod
    public void ring(PluginCall call) {
        String id = call.getString("id");
        if (id == null) {
            call.reject("Which call?");
            return;
        }
        Rings.Ring ring = new Rings.Ring(id, call.getString("conversation", ""), call.getString("name", ""), call.getBoolean("video", false), call.getBoolean("group", false), "");
        boolean shown = !MainActivity.onScreen() && Rings.show(getContext(), ring);
        call.resolve(new JSObject().put("shown", shown));
    }

    @PluginMethod
    public void stopRing(PluginCall call) {
        Rings.stop(getContext(), call.getString("id"));
        call.resolve();
    }

    @PluginMethod
    public void callStarted(PluginCall call) {
        start(call, new Intent(getContext(), KeepAliveService.Call.class).putExtra(KeepAliveService.TITLE, call.getString("name", "")).putExtra(KeepAliveService.VIDEO, call.getBoolean("video", false)));
    }

    @PluginMethod
    public void callEnded(PluginCall call) {
        stop(KeepAliveService.Call.class);
        call.resolve();
    }

    /** Where the call is heard. Answers, like the "sound" event, { now, outputs }. */
    @PluginMethod
    public void soundStart(PluginCall call) {
        boolean video = call.getBoolean("video", false);
        onSound(call, () -> {
            if (sound == null) sound = new CallSound(getContext(), () -> notifyListeners("sound", soundState()));
            sound.start(video);
            // The volume buttons are for the call now.
            getActivity().setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);
        });
    }

    @PluginMethod
    public void soundUse(PluginCall call) {
        CallSound.Out out = CallSound.Out.of(call.getString("to"));
        onSound(call, () -> {
            if (sound != null && out != null) sound.use(out);
        });
    }

    @PluginMethod
    public void soundStop(PluginCall call) {
        onSound(call, this::endSound);
    }

    private void onSound(PluginCall call, Runnable work) {
        getBridge().executeOnMainThread(() -> {
            try {
                work.run();
                call.resolve(soundState());
            } catch (RuntimeException e) {
                call.reject("This phone doesn't let the app choose where a call is heard", e);
            }
        });
    }

    private void endSound() {
        if (sound == null) return;
        sound.stop();
        sound = null;
        getActivity().setVolumeControlStream(AudioManager.USE_DEFAULT_STREAM_TYPE);
    }

    private JSObject soundState() {
        JSArray outputs = new JSArray();
        if (sound != null) for (CallSound.Out out : sound.outputs()) outputs.put(out.id());
        return new JSObject().put("now", sound == null ? "" : sound.now().id()).put("outputs", outputs);
    }

    /* ---------- videos ---------- */

    /** A video fills the screen, or doesn't any more. A wide one turns the screen on its side, whichever way round. */
    @PluginMethod
    public void fillScreen(PluginCall call) {
        boolean on = call.getBoolean("on", false);
        boolean wide = call.getBoolean("wide", true);
        getBridge().executeOnMainThread(() -> {
            Activity activity = getActivity();
            activity.setRequestedOrientation(on && wide ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(activity.getWindow(), activity.getWindow().getDecorView());
            bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            if (on) bars.hide(WindowInsetsCompat.Type.systemBars());
            else bars.show(WindowInsetsCompat.Type.systemBars());
            call.resolve();
        });
    }

    /* ---------- uploads ---------- */

    @PluginMethod
    public void uploadStarted(PluginCall call) {
        start(call, new Intent(getContext(), KeepAliveService.Upload.class).putExtra(KeepAliveService.TITLE, call.getString("title", "Uploading")));
    }

    @PluginMethod
    public void uploadProgress(PluginCall call) {
        KeepAliveService.Upload.update(getContext(), call.getString("title", "Uploading"), call.getInt("percent", 0));
        call.resolve();
    }

    /** With a title, leaves a notification behind that says how it went. */
    @PluginMethod
    public void uploadEnded(PluginCall call) {
        KeepAliveService.Upload.going = false;
        stop(KeepAliveService.Upload.class);
        String title = call.getString("title");
        if (title != null && !MainActivity.onScreen()) {
            Chats.post(getContext(), DONE, KeepAliveService.quiet(getContext(), title).setContentText(call.getString("text", "")).setAutoCancel(true));
        }
        call.resolve();
    }

    /* ---------- staying connected without Firebase ---------- */

    @PluginMethod
    public void standby(PluginCall call) {
        if (call.getBoolean("on", false)) {
            start(call, new Intent(getContext(), KeepAliveService.Standby.class));
        } else {
            stop(KeepAliveService.Standby.class);
            call.resolve();
        }
    }

    /** What Android lets the app do for calls: { notifications, fullScreen, battery }. */
    @PluginMethod
    public void allowed(PluginCall call) {
        PowerManager power = getContext().getSystemService(PowerManager.class);
        call.resolve(
            new JSObject()
                .put("notifications", Rings.allowed(getContext()))
                .put("fullScreen", Rings.fullScreenAllowed(getContext()))
                .put("battery", power.isIgnoringBatteryOptimizations(getContext().getPackageName()))
        );
    }

    /**
     * Asks Android not to cut the connection while the phone sleeps. Only used when the person turns
     * on staying connected. (Google Play has rules about this permission; a sideloaded app is free to ask.)
     */
    @SuppressLint("BatteryLife")
    @PluginMethod
    public void askBattery(PluginCall call) {
        open(call, new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri()));
    }

    @PluginMethod
    public void askFullScreen(PluginCall call) {
        if (Build.VERSION.SDK_INT < 34) call.resolve();
        else open(call, new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, packageUri()));
    }

    /** A notification for something that just arrived over the live connection. */
    @PluginMethod
    public void showNotification(PluginCall call) {
        String path = call.getString("url", "/");
        String tag = call.getString("tag", "activity");
        if (MainActivity.onScreen()) {
            call.resolve();
            return;
        }
        String title = call.getString("title", "Human");
        String body = call.getString("body", "");
        String chat = tag.startsWith("chat-") ? tag.substring(5) : null;
        if (Chats.isId(chat)) Chats.show(getContext(), new Chats.Chat(chat, title, body));
        else Chats.post(getContext(), tag, Chats.builder(getContext(), call.getString("channel", "activity"), tag, path, title, body));
        call.resolve();
    }

    private Uri packageUri() {
        return Uri.parse("package:" + getContext().getPackageName());
    }

    private void open(PluginCall call, Intent intent) {
        try {
            getActivity().startActivity(intent);
            call.resolve();
        } catch (RuntimeException e) {
            call.reject("This phone doesn't have that setting");
        }
    }

    /**
     * Plain startService, because the app is on screen: startForegroundService would crash the app
     * if the work ended before the service was up.
     */
    private void start(PluginCall call, Intent service) {
        try {
            if (!MainActivity.onScreen()) throw new IllegalStateException("not on screen");
            getContext().startService(service);
            call.resolve();
        } catch (RuntimeException e) {
            call.reject("Android only allows this while the app is open", "NOT_ON_SCREEN");
        }
    }

    private void stop(Class<? extends KeepAliveService> service) {
        getContext().stopService(new Intent(getContext(), service));
    }

    /* ---------- "Share" in other apps ---------- */

    private void takeShare(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        boolean again = (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        String path = Chats.opened(intent);
        if (path != null && !again) {
            getActivity().setIntent(new Intent(Intent.ACTION_MAIN));
            if (!path.isEmpty()) notifyListeners("open", new JSObject().put("path", path), true);
            return;
        }
        if (again || !(Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action))) return;
        // Handled now: don't bring it up again when the page restarts.
        getActivity().setIntent(new Intent(Intent.ACTION_MAIN));

        JSArray files = new JSArray();
        ContentResolver resolver = getContext().getContentResolver();
        for (Uri uri : sharedFiles(intent)) {
            if (files.length() < MAX_FILES) files.put(describe(resolver, uri, intent.getType()));
        }
        String text = sharedText(intent.getStringExtra(Intent.EXTRA_SUBJECT), intent.getCharSequenceExtra(Intent.EXTRA_TEXT));
        if (files.length() == 0 && text.isEmpty()) return;
        notifyListeners("share", new JSObject().put("text", text).put("files", files), true);
    }

    private Set<Uri> sharedFiles(Intent intent) {
        List<Uri> all = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> many = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (many != null) all.addAll(many);
        } else {
            all.add(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class));
        }
        ClipData clip = intent.getClipData();
        for (int i = 0; clip != null && i < clip.getItemCount(); i++) all.add(clip.getItemAt(i).getUri());
        Set<Uri> good = new LinkedHashSet<>();
        for (Uri uri : all) if (fromAnotherApp(uri, getContext().getPackageName())) good.add(uri);
        return good;
    }

    /** Another app must not be able to name one of our own private files and have it posted. */
    static boolean fromAnotherApp(Uri uri, String us) {
        return uri != null && allowedSource(uri.getScheme(), uri.getAuthority(), us);
    }

    static boolean allowedSource(String scheme, String authority, String us) {
        if (!"content".equals(scheme) || authority == null) return false;
        // "10@app.human.social.fileprovider" is the same place, for one of the phone's users.
        String host = authority.substring(authority.lastIndexOf('@') + 1).toLowerCase(Locale.ROOT);
        return !host.isEmpty() && !host.equals(us) && !host.startsWith(us + ".");
    }

    /** One text for a post: many apps send a page's title as the subject and its link as the text. */
    static String sharedText(String subject, CharSequence text) {
        String body = text == null ? "" : text.toString().trim();
        String title = subject == null ? "" : subject.trim();
        if (title.isEmpty() || body.contains(title)) return body;
        return body.isEmpty() ? title : title + "\n" + body;
    }

    private static JSObject describe(ContentResolver resolver, Uri uri, String fallbackType) {
        JSObject file = new JSObject().put("uri", uri.toString()).put("name", "shared");
        String type = null;
        try {
            type = resolver.getType(uri);
            try (Cursor c = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    if (!c.isNull(0)) file.put("name", c.getString(0));
                    if (!c.isNull(1)) file.put("size", c.getLong(1));
                }
            }
        } catch (RuntimeException ignored) {
            // Some apps don't answer. The page tries to read the file anyway.
        }
        if (type == null) type = fallbackType;
        return file.put("type", type == null ? "" : type);
    }
}
