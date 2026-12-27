package app.human.social;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import com.getcapacitor.Logger;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/** The Decline and Hang up buttons on call notifications. */
public class CallActionReceiver extends BroadcastReceiver {

    private static final String DECLINE = "app.human.social.DECLINE";
    private static final String HANG_UP = "app.human.social.HANG_UP";

    static PendingIntent decline(Context context, Rings.Ring ring) {
        Intent intent = new Intent(context, CallActionReceiver.class).setAction(DECLINE).putExtras(ring.toBundle());
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static PendingIntent hangUp(Context context) {
        Intent intent = new Intent(context, CallActionReceiver.class).setAction(HANG_UP);
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (HANG_UP.equals(intent.getAction())) {
            HumanPhonePlugin.callAction("hangup", null);
        } else if (DECLINE.equals(intent.getAction())) {
            Rings.Ring ring = Rings.Ring.from(intent.getExtras());
            if (ring == null) return;
            PendingResult waiting = goAsync();
            decline(context, ring, waiting::finish);
        }
    }

    static void declined(Context context, Rings.Ring ring) {
        if (ring != null) decline(context.getApplicationContext(), ring, () -> {});
    }

    /** Tells the caller, through the page when it's running, or else straight to the server. */
    private static void decline(Context context, Rings.Ring ring, Runnable done) {
        Rings.stop(context, ring.id());
        if (HumanPhonePlugin.isRunning()) {
            HumanPhonePlugin.callAction("decline", ring);
            done.run();
            return;
        }
        String server = HumanAppPlugin.savedUrl(context);
        if (server == null || ring.decline().isEmpty()) {
            done.run();
            return;
        }
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(server + "/api/calls/decline").openConnection();
                c.setConnectTimeout(5000);
                c.setReadTimeout(4000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.getOutputStream().write(new JSONObject().put("ticket", ring.decline()).toString().getBytes(StandardCharsets.UTF_8));
                c.getResponseCode();
                c.disconnect();
            } catch (IOException | JSONException e) {
                // The caller hears it ring until the server gives up.
                Logger.error("Couldn't tell the server about a declined call", e);
            } finally {
                done.run();
            }
        }).start();
    }
}
