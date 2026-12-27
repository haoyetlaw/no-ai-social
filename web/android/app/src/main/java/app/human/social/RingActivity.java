package app.human.social;

import android.app.KeyguardManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import java.lang.ref.WeakReference;

/**
 * The full-screen "someone is calling" that shows over the lock screen. Answering a locked phone
 * asks to unlock it first, because the call opens in the app, with everything else in it.
 *
 * Not exported: nothing else on the phone can make Human pick up a call.
 */
public class RingActivity extends AppCompatActivity {

    private static final String ANSWER = "app.human.social.ANSWER";
    private static WeakReference<RingActivity> showing = new WeakReference<>(null);

    private Rings.Ring ring;

    static PendingIntent open(Context context, Rings.Ring ring, boolean answer) {
        Intent intent = new Intent(context, RingActivity.class).putExtras(ring.toBundle()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (answer) intent.setAction(ANSWER);
        return PendingIntent.getActivity(context, answer ? 1 : 2, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void close() {
        RingActivity activity = showing.get();
        if (activity != null) activity.runOnUiThread(activity::finish);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Always a dark screen, so the clock and battery are light whatever the phone's theme.
        SystemBarStyle dark = SystemBarStyle.dark(Color.TRANSPARENT);
        EdgeToEdge.enable(this, dark, dark);
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setContentView(R.layout.activity_ring);
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.ring_root), (v, all) -> {
            Insets bars = all.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return all;
        });
        findViewById(R.id.ring_answer).setOnClickListener(v -> answer());
        findViewById(R.id.ring_decline).setOnClickListener(v -> {
            CallActionReceiver.declined(this, ring);
            finish();
        });
        showing = new WeakReference<>(this);
        handle(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handle(intent);
    }

    private void handle(Intent intent) {
        ring = Rings.Ring.from(intent.getExtras());
        Rings.Ring now = Rings.current();
        // The call ended in the meantime, or the app was opened from the list of recent apps.
        if (ring == null || now == null || !now.id().equals(ring.id())) {
            finish();
            return;
        }
        String name = ring.name().isEmpty() ? "Someone" : ring.name();
        ((TextView) findViewById(R.id.ring_name)).setText(name);
        ((TextView) findViewById(R.id.ring_kind)).setText("Incoming " + ring.kind().toLowerCase(java.util.Locale.ROOT));
        String letters = name.replaceFirst("^@", "");
        ((TextView) findViewById(R.id.ring_initial)).setText(letters.isEmpty() ? "?" : letters.substring(0, letters.offsetByCodePoints(0, 1)).toUpperCase(java.util.Locale.ROOT));
        boolean locked = getSystemService(KeyguardManager.class).isDeviceLocked();
        findViewById(R.id.ring_unlock).setVisibility(locked ? View.VISIBLE : View.GONE);
        if (ANSWER.equals(intent.getAction())) answer();
    }

    private void answer() {
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (!keyguard.isKeyguardLocked()) {
            openCall();
            return;
        }
        keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
            @Override
            public void onDismissSucceeded() {
                openCall();
            }
        });
    }

    private void openCall() {
        if (ring == null) return;
        HumanPhonePlugin.callAction("answer", ring);
        startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        Rings.stop(this, ring.id());
        finish();
    }

    @Override
    protected void onDestroy() {
        if (showing.get() == this) showing.clear();
        super.onDestroy();
    }
}
