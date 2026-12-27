package app.human.social;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.WebView;
import androidx.activity.result.ActivityResult;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.MalformedURLException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

/**
 * Remembers which Human server the app opens and lets the web pages change it, plus small
 * bits of glue the web app needs from Android.
 *
 * JavaScript: Capacitor.Plugins.HumanApp.get() / set({ url }) / clear() / reload() / setSystemBars({ color, dark })
 * / allowLocalNetwork({ url }) / startGoogleSignIn() / saveStart, saveWrite, saveEnd / openNotificationSettings(), and the "signIn" event.
 */
@CapacitorPlugin(
    name = "HumanApp",
    permissions = @Permission(alias = HumanAppPlugin.LOCAL_NETWORK, strings = { "android.permission.ACCESS_LOCAL_NETWORK" })
)
public class HumanAppPlugin extends Plugin {

    static final String LOCAL_NETWORK = "localNetwork";
    private static final String PREFS = "human";
    private static final String KEY = "server_url";
    private static final String VERIFIER = "sign_in_verifier";

    /** A file being written by saveStart / saveWrite / saveEnd. */
    private record Saving(Uri uri, OutputStream out, boolean inDownloads) {}

    private final Map<String, Saving> saves = new ConcurrentHashMap<>();

    /** The saved server origin, such as "http://192.168.1.20:8080", or null on first launch. */
    static String savedUrl(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null);
    }

    /** Only http(s) origins are accepted; anything after the host and port is dropped. */
    static String toOrigin(String raw) {
        if (raw == null) return null;
        try {
            URL u = new URL(raw.trim());
            String scheme = u.getProtocol().toLowerCase(Locale.ROOT);
            if (u.getHost().isEmpty() || !(scheme.equals("http") || scheme.equals("https"))) return null;
            return scheme + "://" + u.getHost().toLowerCase(Locale.ROOT) + (u.getPort() > 0 ? ":" + u.getPort() : "");
        } catch (MalformedURLException e) {
            return null;
        }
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

    @Override
    public void load() {
        // The app was closed while the person was signing in, and the browser just opened it again.
        finishSignIn(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        finishSignIn(intent);
    }

    @Override
    protected void handleOnDestroy() {
        for (String id : saves.keySet()) discard(saves.remove(id));
        super.handleOnDestroy();
    }

    /**
     * Google refuses to sign people in inside an app's web view, so this opens the phone's browser
     * on the server's /app-signin page. The browser comes back with a one-time code, which only
     * works together with the secret kept here (see SignInSecret).
     */
    @PluginMethod
    public void startGoogleSignIn(PluginCall call) {
        String server = savedUrl(getContext());
        if (server == null) {
            call.reject("No server is set");
            return;
        }
        String verifier = SignInSecret.create();
        prefs().edit().putString(VERIFIER, verifier).commit();
        Uri page = Uri.parse(server + "/app-signin").buildUpon().appendQueryParameter("challenge", SignInSecret.challenge(verifier)).build();
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, page).addCategory(Intent.CATEGORY_BROWSABLE));
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("This phone has no web browser to sign in with");
        }
    }

    /** Hands the browser's one-time code, with our secret, to the web app. Works once per attempt. */
    private void finishSignIn(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (link == null || !"app.human.social".equals(link.getScheme()) || !"signin".equals(link.getHost())) return;
        String code = link.getQueryParameter("code");
        String verifier = prefs().getString(VERIFIER, null);
        // Someone else's link, or one that was already used.
        if (code == null || verifier == null) return;
        prefs().edit().remove(VERIFIER).commit();
        JSObject data = new JSObject();
        data.put("code", code);
        data.put("verifier", verifier);
        // Kept until the page is ready to listen, for when the app had to start from scratch.
        notifyListeners("signIn", data, true);
    }

    /** Opens Android's notification settings for Human. */
    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
        intent.putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        getActivity().startActivity(intent);
        call.resolve();
    }

    /**
     * Saves a file from the web app, which a web view can't do by itself. The page calls saveStart,
     * then saveWrite with base64 pieces, then saveEnd, so big videos never sit in memory whole.
     * Files go to Downloads; Android 9 and older asks where to put them.
     */
    @PluginMethod
    public void saveStart(PluginCall call) {
        String name = call.getString("name", "download");
        String mime = call.getString("mime", "application/octet-stream");
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            Intent pick = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            pick.addCategory(Intent.CATEGORY_OPENABLE);
            pick.setType(mime);
            pick.putExtra(Intent.EXTRA_TITLE, name);
            startActivityForResult(call, pick, "savePlacePicked");
            return;
        }
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, mime);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        open(call, getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values), true);
    }

    @ActivityCallback
    private void savePlacePicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.reject("Cancelled", "CANCELLED");
            return;
        }
        open(call, data.getData(), false);
    }

    private void open(PluginCall call, Uri uri, boolean inDownloads) {
        try {
            OutputStream out = uri == null ? null : getContext().getContentResolver().openOutputStream(uri);
            if (out == null) throw new IOException("no output stream");
            String id = UUID.randomUUID().toString();
            saves.put(id, new Saving(uri, out, inDownloads));
            call.resolve(new JSObject().put("id", id));
        } catch (IOException e) {
            call.reject("Couldn't save that file", e);
        }
    }

    @PluginMethod
    public void saveWrite(PluginCall call) {
        String id = call.getString("id", "");
        Saving saving = saves.get(id);
        String data = call.getString("data");
        if (saving == null || data == null) {
            call.reject("That file isn't being saved");
            return;
        }
        try {
            saving.out.write(Base64.decode(data, Base64.DEFAULT));
            call.resolve();
        } catch (IOException | IllegalArgumentException e) {
            // Most often the phone is full. Don't leave half a file behind.
            discard(saves.remove(id));
            call.reject("Couldn't save that file. Check that your phone has space left", e);
        }
    }

    @PluginMethod
    public void saveEnd(PluginCall call) {
        Saving saving = saves.remove(call.getString("id", ""));
        if (saving == null) {
            call.reject("That file isn't being saved");
            return;
        }
        if (call.getBoolean("discard", false)) {
            discard(saving);
            call.resolve();
            return;
        }
        try {
            saving.out.close();
            if (saving.inDownloads) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                getContext().getContentResolver().update(saving.uri, done, null, null);
            }
            call.resolve();
        } catch (IOException e) {
            discard(saving);
            call.reject("Couldn't save that file. Check that your phone has space left", e);
        }
    }

    private void discard(Saving saving) {
        if (saving == null) return;
        ContentResolver files = getContext().getContentResolver();
        try {
            saving.out.close();
        } catch (IOException ignored) {
            // It's being deleted anyway.
        }
        try {
            if (saving.inDownloads) files.delete(saving.uri, null, null);
            else DocumentsContract.deleteDocument(files, saving.uri);
        } catch (IOException | RuntimeException e) {
            Logger.error("Couldn't remove an unfinished file", e);
        }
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
        // What this app can do. The website compares it with web/src/lib/android-level.json.
        ret.put("level", BuildConfig.APP_LEVEL);
        ret.put("oldWebView", !getBridge().isMinimumWebViewInstalled());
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

    /**
     * Android 17 and newer only let an app reach the home network, such as 192.168.1.20, once the
     * person agrees. Asks when that's needed. Resolves with { asked, granted }.
     */
    @PluginMethod
    public void allowLocalNetwork(PluginCall call) {
        String origin = toOrigin(call.getString("url", savedUrl(getContext())));
        boolean needed = Build.VERSION.SDK_INT >= 37 && getPermissionState(LOCAL_NETWORK) != PermissionState.GRANTED && isLocal(origin);
        if (needed) requestPermissionForAlias(LOCAL_NETWORK, call, "localNetworkAnswered");
        else call.resolve(new JSObject().put("asked", false).put("granted", true));
    }

    @PermissionCallback
    private void localNetworkAnswered(PluginCall call) {
        call.resolve(new JSObject().put("asked", true).put("granted", getPermissionState(LOCAL_NETWORK) == PermissionState.GRANTED));
    }

    /** Whether this address is on the phone's own network. Looks names up, so not for the main thread. */
    static boolean isLocal(String origin) {
        if (origin == null) return false;
        try {
            for (InetAddress a : InetAddress.getAllByName(new URL(origin).getHost())) {
                byte[] b = a.getAddress();
                boolean carrier = b.length == 4 && (b[0] & 0xff) == 100 && (b[1] & 0xc0) == 64; // 100.64.0.0/10
                boolean unique = b.length == 16 && (b[0] & 0xfe) == 0xfc; // fc00::/7
                if (a.isSiteLocalAddress() || a.isLinkLocalAddress() || carrier || unique) return true;
            }
        } catch (IOException e) {
            // Names like "computer.local" only resolve on the home network.
            return origin.endsWith(".local") || origin.contains(".local:");
        }
        return false;
    }

    /** Tries the saved server again after it couldn't be reached. */
    @PluginMethod
    public void reload(PluginCall call) {
        String url = savedUrl(getContext());
        call.resolve();
        if (url != null) {
            // Otherwise the back button would lead to the "can't reach" screen again.
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView webView) {
                    if (webView.getUrl() == null || !webView.getUrl().startsWith(url)) return;
                    webView.clearHistory();
                    webView.post(() -> getBridge().removeWebViewListener(this));
                }
            });
            getActivity().runOnUiThread(() -> getBridge().getWebView().loadUrl(url));
        }
    }
}
