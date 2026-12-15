package app.human.social;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Remembers which Human server the app opens and lets the web pages change it, plus small
 * bits of glue the web app needs from Android.
 *
 * JavaScript: Capacitor.Plugins.HumanApp.get() / set({ url }) / clear() / reload() / setSystemBars({ color, dark }).
 */
@CapacitorPlugin(name = "HumanApp")
public class HumanAppPlugin extends Plugin {

    private static final String PREFS = "human";
    private static final String KEY = "server_url";

    /** The saved server origin, such as "http://192.168.1.20:8080", or null on first launch. */
    static String savedUrl(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null);
    }

    /** Only http(s) origins are accepted; anything after the host and port is dropped. */
    static String toOrigin(String raw) {
        if (raw == null) return null;
        Uri u = Uri.parse(raw.trim());
        String scheme = u.getScheme();
        if (scheme == null || u.getHost() == null || u.getHost().isEmpty()) return null;
        scheme = scheme.toLowerCase();
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        return scheme + "://" + u.getHost().toLowerCase() + (u.getPort() > 0 ? ":" + u.getPort() : "");
    }

    /**
     * The bundled capacitor.config.json with server.url set to the saved address. Capacitor reads
     * its config from a file, so the edited copy goes in the app's private storage.
     */
    static CapConfig configFor(Context context, String server) {
        try (InputStream in = context.getAssets().open("capacitor.config.json")) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            for (int n; (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
            JSONObject json = new JSONObject(buf.toString(StandardCharsets.UTF_8.name()));
            JSONObject serverJson = json.optJSONObject("server");
            if (serverJson == null) {
                serverJson = new JSONObject();
                json.put("server", serverJson);
            }
            serverJson.put("url", server);

            File dir = new File(context.getFilesDir(), "capacitor");
            if (!dir.isDirectory() && !dir.mkdirs()) return null;
            try (FileOutputStream out = new FileOutputStream(new File(dir, "capacitor.config.json"))) {
                out.write(json.toString().getBytes(StandardCharsets.UTF_8));
            }
            return CapConfig.loadFromFile(context, dir.getAbsolutePath());
        } catch (Exception e) {
            Logger.error("Couldn't apply the saved server address", e);
            return null;
        }
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Starts the app again from scratch so Capacitor picks up the new address. */
    private void restart() {
        Activity activity = getActivity();
        Intent intent = new Intent(activity, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        activity.runOnUiThread(() -> {
            activity.startActivity(intent);
        });
    }

    @PluginMethod
    public void get(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("url", savedUrl(getContext()));
        String fallback = toOrigin(BuildConfig.DEFAULT_SERVER_URL);
        ret.put("defaultUrl", fallback == null ? "" : fallback);
        ret.put("push", BuildConfig.PUSH_ENABLED);
        ret.put("version", BuildConfig.VERSION_NAME);
        call.resolve(ret);
    }

    @PluginMethod
    public void set(PluginCall call) {
        String origin = toOrigin(call.getString("url"));
        if (origin == null) {
            call.reject("That isn't a web address. Try something like http://192.168.1.20:8080");
            return;
        }
        prefs().edit().putString(KEY, origin).commit();
        call.resolve();
        restart();
    }

    @PluginMethod
    public void clear(PluginCall call) {
        prefs().edit().remove(KEY).commit();
        call.resolve();
        restart();
    }

    /**
     * Colours the strip behind the status and navigation bars to match the page, and picks dark
     * or light icons for it. The web app calls this when its theme changes.
     */
    @PluginMethod
    public void setSystemBars(PluginCall call) {
        String color = call.getString("color");
        Boolean dark = call.getBoolean("dark", false);
        Activity activity = getActivity();
        activity.runOnUiThread(() -> {
            try {
                if (color != null) activity.getWindow().getDecorView().setBackgroundColor(Color.parseColor(color));
            } catch (IllegalArgumentException ignored) {
                // Not a colour Android understands: keep the current one.
            }
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(activity.getWindow(), activity.getWindow().getDecorView());
            bars.setAppearanceLightStatusBars(!dark);
            bars.setAppearanceLightNavigationBars(!dark);
            call.resolve();
        });
    }

    /** Tries the saved server again after it couldn't be reached. */
    @PluginMethod
    public void reload(PluginCall call) {
        String url = savedUrl(getContext());
        call.resolve();
        if (url != null) {
            getActivity().runOnUiThread(() -> getBridge().getWebView().loadUrl(url));
        }
    }
}
