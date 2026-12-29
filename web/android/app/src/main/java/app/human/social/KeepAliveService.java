package app.human.social;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Logger;

/**
 * Android freezes an app soon after it leaves the screen, unless it shows a notification about what
 * it's still doing. There's one of these for each thing worth going on with: a call, an upload,
 * and staying connected for calls and messages. The work itself happens in the page.
 *
 * They're started while the app is on screen, which is also what lets a call keep the microphone.
 */
public abstract class KeepAliveService extends Service {

    static final String TITLE = "title";
    static final String VIDEO = "video";
    private static final String QUIET_CHANNEL = "ongoing";
    /** Nothing goes on for longer than this without being started again. */
    private static final long WAKE_MS = 6 * 60 * 60 * 1000L;

    private PowerManager.WakeLock wake;

    abstract int id();

    /** What Android calls this kind of work: a sum of ServiceInfo.FOREGROUND_SERVICE_TYPE_ values. */
    abstract int types(Intent intent);

    abstract Notification notification(Intent intent);

    /** Whether the phone's processor must stay on, which costs battery. */
    boolean keepsAwake() {
        return true;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // When the app dies just as this starts, Android starts it again by itself. There's no page then, so no call either,
        // and nothing would ever take the notification away.
        if (intent == null || !HumanPhonePlugin.isRunning()) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        try {
            createQuietChannel(this);
            ServiceCompat.startForeground(this, id(), notification(intent), types(intent));
            if (keepsAwake() && wake == null) {
                wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "human:" + getClass().getSimpleName());
                wake.acquire(WAKE_MS);
            }
        } catch (RuntimeException e) {
            // Android said no, such as when the app had just left the screen. The work goes on as long as it can.
            Logger.error("Couldn't keep going in the background", e);
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    /** Android's time limit for this kind of work (6 hours a day for uploads). */
    @Override
    public void onTimeout(int startId, int fgsType) {
        stopSelf();
    }

    /** Swiped away from the recent apps: the page is gone, and the work with it. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (wake != null && wake.isHeld()) wake.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    static NotificationCompat.Builder quiet(Context context, String title) {
        createQuietChannel(context);
        return new NotificationCompat.Builder(context, QUIET_CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(context, R.color.notification_accent))
            .setContentTitle(title)
            .setContentIntent(Rings.openApp(context))
            .setOnlyAlertOnce(true)
            .setSilent(true);
    }

    private static void createQuietChannel(Context context) {
        NotificationChannel channel = new NotificationChannel(QUIET_CHANNEL, context.getString(R.string.channel_now), NotificationManager.IMPORTANCE_LOW);
        channel.setDescription(context.getString(R.string.channel_now_about));
        channel.setShowBadge(false);
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    static boolean has(Context context, String permission) {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }

    /** Keeps a call's microphone and camera on, with a Hang up button. */
    public static class Call extends KeepAliveService {

        @Override
        int id() {
            return 7002;
        }

        @Override
        int types(Intent intent) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return 0;
            int types = 0;
            // Android refuses a type whose permission isn't there.
            if (has(this, Manifest.permission.RECORD_AUDIO)) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (intent.getBooleanExtra(VIDEO, false) && has(this, Manifest.permission.CAMERA)) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            if (types == 0) throw new SecurityException("No microphone permission");
            return types;
        }

        @Override
        Notification notification(Intent intent) {
            String name = intent.getStringExtra(TITLE);
            Person other = new Person.Builder().setName(name == null || name.isEmpty() ? "Human" : name).setImportant(true).build();
            return quiet(this, name)
                .setContentText(getString(R.string.call_now))
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setOngoing(true)
                .setUsesChronometer(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setStyle(NotificationCompat.CallStyle.forOngoingCall(other, CallActionReceiver.hangUp(this)))
                .build();
        }
    }

    /** Lets an upload finish. Its notification shows how far it is. */
    public static class Upload extends KeepAliveService {

        static final int ID = 7003;
        /** Off once the last upload ends, so a late update doesn't bring the notification back. */
        static volatile boolean going;

        @Override
        int id() {
            return ID;
        }

        @Override
        int types(Intent intent) {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ? 0 : ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
        }

        @Override
        Notification notification(Intent intent) {
            going = true;
            return progress(this, intent.getStringExtra(TITLE), 0);
        }

        @Override
        public void onDestroy() {
            going = false;
            super.onDestroy();
        }

        static Notification progress(Context context, String title, int percent) {
            return quiet(context, title).setCategory(NotificationCompat.CATEGORY_PROGRESS).setOngoing(true).setProgress(100, percent, percent <= 0).build();
        }

        static void update(Context context, String title, int percent) {
            if (!going || !Rings.allowed(context)) return;
            try {
                NotificationManagerCompat.from(context).notify(ID, progress(context, title, percent));
            } catch (SecurityException ignored) {
                // Notifications were just turned off.
            }
        }
    }

    /** Keeps the live connection open, so calls ring and messages arrive without Firebase. */
    public static class Standby extends KeepAliveService {

        @Override
        int id() {
            return 7004;
        }

        @Override
        int types(Intent intent) {
            return Build.VERSION.SDK_INT < 34 ? 0 : ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
        }

        @Override
        Notification notification(Intent intent) {
            return quiet(this, getString(R.string.standby)).setContentText(getString(R.string.standby_off)).setPriority(NotificationCompat.PRIORITY_MIN).setOngoing(true).build();
        }

        @Override
        boolean keepsAwake() {
            return false;
        }
    }
}
