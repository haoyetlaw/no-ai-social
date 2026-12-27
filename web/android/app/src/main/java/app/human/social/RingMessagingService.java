package app.human.social;

import androidx.annotation.NonNull;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/**
 * Pushes from the server (api/src/push.rs). Calls and messages come as plain data
 * and are shown here, even when the app is closed, so that calls ring and messages can be answered.
 * Everything else is a notification that Android shows by itself.
 */
public class RingMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        String type = data.get("type");
        if ("call_over".equals(type)) {
            Rings.stop(this, data.get("call"));
        } else if ("call".equals(type)) {
            Rings.Ring ring = ringFrom(data);
            // On screen, the page rings.
            if (ring != null && !MainActivity.onScreen()) Rings.show(this, ring);
        } else if ("message".equals(type)) {
            Chats.Chat chat = chatFrom(data);
            // On screen, the page shows it.
            if (chat != null && !MainActivity.onScreen()) Chats.show(this, chat);
        } else {
            super.onMessageReceived(message);
        }
    }

    static Rings.Ring ringFrom(Map<String, String> data) {
        String id = data.get("call");
        if (id == null || id.isEmpty()) return null;
        return new Rings.Ring(id, or(data.get("conversation")), or(data.get("name")), "true".equals(data.get("video")), "true".equals(data.get("group")), or(data.get("decline")));
    }

    static Chats.Chat chatFrom(Map<String, String> data) {
        String id = data.get("conversation");
        return Chats.isId(id) ? new Chats.Chat(id, or(data.get("title")), or(data.get("body"))) : null;
    }

    private static String or(String s) {
        return s == null ? "" : s;
    }
}
