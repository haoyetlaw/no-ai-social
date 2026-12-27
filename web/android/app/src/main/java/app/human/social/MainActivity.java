package app.human.social;

import android.os.Bundle;
import android.webkit.CookieManager;
import androidx.activity.EdgeToEdge;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;

/**
 * The whole app is the Human web app, loaded from the server the person picked on first launch.
 *
 * With no server saved yet, Capacitor opens the small bundled page in android-shell/, which asks
 * for the address. Once saved, the app starts with that address as Capacitor's server.url, so the
 * native plugins (camera, push, share) are available to the web app. If the server can't be
 * reached, Capacitor falls back to the same bundled page, which offers Try again.
 */
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(HumanAppPlugin.class);
        String server = HumanAppPlugin.savedUrl(this);
        if (server != null) {
            CapConfig withServer = HumanAppPlugin.configFor(this, server);
            if (withServer != null) {
                config = withServer;
            }
        }
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // Shows behind the status bar until the page sets its own colour.
        getWindow().getDecorView().setBackgroundColor(ContextCompat.getColor(this, R.color.app_background));
    }

    /** The sign-in is a cookie. Android saves cookies now and then; make sure it has before the app is closed. */
    @Override
    public void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }
}
