package app.human.social;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;

/** Notifications about new messages, which can be answered without opening the app. */
final class Chats {

    /** A chat with something new in it. `body` says who wrote, never what: the server can't read it. */
    record Chat(String id, String title, String body) {
        Intent into(Intent intent) {
            return intent.putExtra("chat", id).putExtra("title", title).putExtra("body", body);
        }

        static Chat from(Intent intent) {
            String id = intent == null ? null : intent.getStringExtra("chat");
            return isId(id) ? new Chat(id, or(intent.getStringExtra("title"), "Human"), or(intent.getStringExtra("body"), "")) : null;
        }

        String path() {
            return "/messages/" + id;
        }

        /** The same as Firebase gives them, so opening the chat clears it (web/src/lib/native.js). */
        String tag() {
            return "chat-" + id;
        }
    }

    static final String CHANNEL = "messages";
    static final String REPLY = "reply";
    private static final long SENT_MS = 2_000;
    private static final String OPEN = "app.human.social.OPEN";

    private Chats() {}

    /** The id goes into an address, so nothing but a plain id gets through. */
    static boolean isId(String id) {
        return id != null && id.matches("[0-9a-fA-F-]{36}");
    }

    static void show(Context context, Chat chat) {
        post(context, chat.tag(), builder(context, CHANNEL, chat.tag(), chat.path(), chat.title(), chat.body()).addAction(reply(context, chat)));
    }

    /** Ends the "sending" Android shows on the notification, and offers another try. */
    static void notSent(Context context, Chat chat, String text) {
        String body = context.getString(R.string.reply_not_sent, text);
        Chat again = new Chat(chat.id(), chat.title(), body);
        post(
            context,
            chat.tag(),
            builder(context, CHANNEL, chat.tag(), chat.path(), chat.title(), body).setStyle(new NotificationCompat.BigTextStyle().bigText(body)).addAction(reply(context, again))
        );
    }

    /**
     * The reply was sent, so its notification can go. Since Android 15 an app can't take away one
     * that was just answered until it has changed it, so there it says so for a moment instead.
     */
    static void sent(Context context, Chat chat) {
        if (Build.VERSION.SDK_INT >= 35) {
            post(context, chat.tag(), builder(context, CHANNEL, chat.tag(), chat.path(), chat.title(), context.getString(R.string.reply_sent)).setSilent(true).setTimeoutAfter(SENT_MS));
        } else {
            NotificationManagerCompat.from(context).cancel(chat.tag(), 0);
        }
    }

    static NotificationCompat.Builder builder(Context context, String channel, String tag, String path, String title, String body) {
        Intent open = new Intent(context, MainActivity.class).setAction(OPEN).putExtra("path", path).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return new NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(context, R.color.notification_accent))
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, tag.hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
    }

    /** Id 0 with a tag is how Firebase posts them too, so opening a chat clears either kind. */
    static void post(Context context, String tag, NotificationCompat.Builder n) {
        if (!Rings.allowed(context)) return;
        try {
            NotificationManagerCompat.from(context).notify(tag, 0, n.build());
        } catch (SecurityException ignored) {
            // Notifications were just turned off.
        }
    }

    /** The path a notification was tapped for, or null when the app was opened some other way. */
    static String opened(Intent intent) {
        if (intent == null || !OPEN.equals(intent.getAction())) return null;
        String path = intent.getStringExtra("path");
        return path != null && path.startsWith("/") && !path.startsWith("//") ? path : "";
    }

    static String textOf(Intent intent) {
        Bundle typed = intent == null ? null : RemoteInput.getResultsFromIntent(intent);
        CharSequence text = typed == null ? null : typed.getCharSequence(REPLY);
        return text == null ? "" : text.toString().trim();
    }

    private static NotificationCompat.Action reply(Context context, Chat chat) {
        // Android writes the words into this intent, so it can't be immutable. It names our own service.
        int writable = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
        PendingIntent send = PendingIntent.getForegroundService(context, chat.tag().hashCode(), chat.into(new Intent(context, ReplyService.class)), writable | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Action.Builder(R.drawable.ic_notification, context.getString(R.string.reply), send)
            .addRemoteInput(new RemoteInput.Builder(REPLY).setLabel(context.getString(R.string.reply_label)).build())
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            // Words here come from people: no replies made up by the phone.
            .setAllowGeneratedReplies(false)
            // Whoever holds a locked phone can't write in its owner's name.
            .setAuthenticationRequired(true)
            .setShowsUserInterface(false)
            .build();
    }

    private static String or(String s, String otherwise) {
        return s == null || s.isEmpty() ? otherwise : s;
    }
}
