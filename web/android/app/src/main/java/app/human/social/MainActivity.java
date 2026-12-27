package app.human.social;

import android.graphics.Color;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.Logger;
import com.getcapacitor.WebViewListener;

/**
 * The whole app is the Human web app, loaded from the server the person picked on first launch.
 *
 * With no server saved yet, Capacitor opens the small bundled page in android-shell/, which asks
 * for the address. Once saved, the app starts with that address as Capacitor's server.url, so the
 * native plugins (camera, push, share) are available to the web app. If the server can't be
 * reached, Capacitor falls back to the same bundled page, which offers Try again.
 */
public class MainActivity extends BridgeActivity {

    /** Whether the person can see the app. While they can, the page rings and shows things itself. */
    static boolean onScreen() {
        return shown != null;
    }

    /** Opening the app anew starts the next one of these before the last one stops, so it matters which one stopped. */
    private static volatile MainActivity shown;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(HumanAppPlugin.class);
        registerPlugin(HumanPhonePlugin.class);
        String server = HumanAppPlugin.savedUrl(this);
        if (server != null) {
            CapConfig withServer = HumanAppPlugin.configFor(this, server);
            if (withServer != null) {
                config = withServer;
            }
        }
        super.onCreate(savedInstanceState);
        SystemBarStyle clear = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT);
        EdgeToEdge.enable(this, clear, clear);
        bridge.addWebViewListener(new WebViewListener() {
            /**
             * Android may stop the page's own process to free memory, mostly while the app is in the
             * background. Without this the whole app would crash; instead it opens again.
             */
            @Override
            public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
                Logger.warn("The page's process stopped (" + (detail.didCrash() ? "crash" : "low memory") + "): opening again");
                recreate();
                return true;
            }
        });
        // Shows behind the status bar until the page sets its own colour.
        getWindow().getDecorView().setBackgroundColor(ContextCompat.getColor(this, R.color.app_background));
    }

    @Override
    public void onStart() {
        shown = this;
        super.onStart();
        // The page takes over the ringing.
        Rings.stop(this, null);
    }

    @Override
    public void onStop() {
        if (shown == this) shown = null;
        super.onStop();
    }

    /** The sign-in is a cookie. Android saves cookies now and then; make sure it has before the app is closed. */
    @Override
    public void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }
}
