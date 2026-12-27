package app.human.social;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.content.ContextCompat;

/**
 * Rings the phone for an incoming call while the app isn't on screen: a notification with Answer
 * and Decline that takes over the whole screen when the phone is locked (see RingActivity).
 * While the app is on screen, the page does the ringing itself.
 */
final class Rings {

    /** One incoming call. `decline` is the server's one-time ticket, or empty when the page is running. */
    record Ring(String id, String conversation, String name, boolean video, boolean group, String decline) {
        Bundle toBundle() {
            Bundle b = new Bundle();
            b.putString("id", id);
            b.putString("conversation", conversation);
            b.putString("name", name);
            b.putBoolean("video", video);
            b.putBoolean("group", group);
            b.putString("decline", decline);
            return b;
        }

        static Ring from(Bundle b) {
            if (b == null || b.getString("id") == null) return null;
            return new Ring(b.getString("id"), b.getString("conversation", ""), b.getString("name", ""), b.getBoolean("video"), b.getBoolean("group"), b.getString("decline", ""));
        }

        /** "Incoming voice call" */
        int incoming() {
            if (group) return video ? R.string.ring_group_video : R.string.ring_group_voice;
            return video ? R.string.ring_video : R.string.ring_voice;
        }
    }

    static final String CHANNEL = "ringing";
    private static final int NOTIFICATION = 7001;
    /** The server gives up after 45 seconds. This is for when we don't hear about it. */
    private static final long RING_MS = 50_000;

    private static Ring current;

    private Rings() {}

    static synchronized Ring current() {
        return current;
    }

    /** Starts ringing. False when Android doesn't let this app show notifications. */
    static synchronized boolean show(Context context, Ring ring) {
        if (!allowed(context)) return false;
        if (current != null) return current.id().equals(ring.id());
        createChannel(context);

        Person caller = new Person.Builder().setName(ring.name().isEmpty() ? "Human" : ring.name()).setImportant(true).build();
        Notification n = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(context, R.color.notification_accent))
            .setContentTitle(ring.name())
            .setContentText(context.getString(ring.incoming()))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setTimeoutAfter(RING_MS)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, CallActionReceiver.decline(context, ring), RingActivity.open(context, ring, true)).setIsVideo(ring.video()))
            .setContentIntent(RingActivity.open(context, ring, false))
            .setFullScreenIntent(RingActivity.open(context, ring, false), true)
            .build();
        // Keeps ringing until it's answered, not just once.
        n.flags |= Notification.FLAG_INSISTENT;
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION, n);
        } catch (SecurityException e) {
            return false;
        }
        current = ring;
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            // The same call may have stopped and rung again since.
            if (current() == ring) stop(context, ring.id());
        }, RING_MS);
        return true;
    }

    /** Stops ringing for this call, or for any call when `id` is null. */
    static synchronized void stop(Context context, String id) {
        if (current == null || (id != null && !id.equals(current.id()))) return;
        current = null;
        NotificationManagerCompat.from(context).cancel(NOTIFICATION);
        RingActivity.close();
    }

    static boolean allowed(Context context) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    /** Whether Android lets a call take over the screen of a locked phone. Off for some people since Android 14. */
    static boolean fullScreenAllowed(Context context) {
        return Build.VERSION.SDK_INT < 34 || context.getSystemService(NotificationManager.class).canUseFullScreenIntent();
    }

    private static void createChannel(Context context) {
        NotificationChannel channel = new NotificationChannel(CHANNEL, context.getString(R.string.channel_calls), NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(context.getString(R.string.channel_calls_about));
        channel.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
        );
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] { 0, 1000, 1000 });
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    static PendingIntent openApp(Context context) {
        Intent open = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
