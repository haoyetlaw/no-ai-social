package app.human.social;

import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import androidx.annotation.RequiresApi;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;

/**
 * Where a call is heard: the speaker, held to the ear, or headphones. The web view would always use
 * the speaker. Used from the main thread only.
 */
final class CallSound {

    enum Out {
        BLUETOOTH,
        WIRED,
        EARPIECE,
        SPEAKER;

        String id() {
            return name().toLowerCase(java.util.Locale.ROOT);
        }

        static Out of(String id) {
            for (Out o : values()) if (o.id().equals(id)) return o;
            return null;
        }
    }

    private final AudioManager audio;
    private final PowerManager.WakeLock atEar;
    private final Runnable changed;
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean on;
    private boolean video;
    /** What the person picked, or null to go by what's plugged in. */
    private Out picked;
    private Out now = Out.SPEAKER;

    private final AudioDeviceCallback plugged = new AudioDeviceCallback() {
        @Override
        public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
            // Someone who puts headphones in wants to hear it there.
            for (AudioDeviceInfo d : added) {
                Out out = kind(d.getType());
                if (out == Out.WIRED || out == Out.BLUETOOTH) picked = null;
            }
            route();
        }

        @Override
        public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
            route();
        }
    };

    CallSound(Context context, Runnable changed) {
        this.changed = changed;
        audio = context.getSystemService(AudioManager.class);
        PowerManager power = context.getSystemService(PowerManager.class);
        atEar = power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK) ? power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "human:ear") : null;
    }

    void start(boolean video) {
        this.video = video;
        if (on) return;
        on = true;
        picked = null;
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        audio.registerAudioDeviceCallback(plugged, main); // tells about what's there already, too
        route();
        // The web view makes a choice of its own when the call's sound starts.
        main.postDelayed(this::route, 1500);
        main.postDelayed(this::route, 4000);
    }

    void use(Out out) {
        if (!on) return;
        picked = out;
        route();
    }

    void stop() {
        if (!on) return;
        on = false;
        main.removeCallbacksAndMessages(null);
        audio.unregisterAudioDeviceCallback(plugged);
        if (Build.VERSION.SDK_INT >= 31) {
            audio.clearCommunicationDevice();
        } else {
            old(null);
        }
        audio.setMode(AudioManager.MODE_NORMAL);
        holdToEar(false);
    }

    Out now() {
        return now;
    }

    List<Out> outputs() {
        return new ArrayList<>(available());
    }

    /** Headphones first. Without any, a voice call goes to the ear and a video call to the speaker. */
    static Out choose(Set<Out> there, Out picked, boolean video) {
        if (picked != null && there.contains(picked)) return picked;
        if (there.contains(Out.BLUETOOTH)) return Out.BLUETOOTH;
        if (there.contains(Out.WIRED)) return Out.WIRED;
        return !video && there.contains(Out.EARPIECE) ? Out.EARPIECE : Out.SPEAKER;
    }

    private void route() {
        if (!on) return;
        Out want = choose(available(), picked, video);
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo device = find(want);
            AudioDeviceInfo current = audio.getCommunicationDevice();
            if (device != null && (current == null || current.getId() != device.getId())) audio.setCommunicationDevice(device);
        } else {
            old(want);
        }
        now = want;
        holdToEar(want == Out.EARPIECE);
        changed.run();
    }

    /** Turns the screen off while the phone is at the ear, so a cheek doesn't hang up. */
    private void holdToEar(boolean hold) {
        if (atEar == null || atEar.isHeld() == hold) return;
        if (hold) atEar.acquire(6 * 60 * 60 * 1000L);
        else atEar.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY);
    }

    private Set<Out> available() {
        Set<Out> there = EnumSet.noneOf(Out.class);
        if (Build.VERSION.SDK_INT >= 31) {
            for (AudioDeviceInfo d : audio.getAvailableCommunicationDevices()) add(there, d);
        } else {
            for (AudioDeviceInfo d : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) add(there, d);
            if (!audio.isBluetoothScoAvailableOffCall()) there.remove(Out.BLUETOOTH);
        }
        // Android has no way to use the earpiece while headphones are plugged in.
        if (there.contains(Out.WIRED)) there.remove(Out.EARPIECE);
        return there;
    }

    private static void add(Set<Out> there, AudioDeviceInfo device) {
        Out out = kind(device.getType());
        if (out != null) there.add(out);
    }

    @RequiresApi(31)
    private AudioDeviceInfo find(Out out) {
        for (AudioDeviceInfo d : audio.getAvailableCommunicationDevices()) if (kind(d.getType()) == out) return d;
        return null;
    }

    static Out kind(int type) {
        return switch (type) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> Out.SPEAKER;
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> Out.EARPIECE;
            case AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET -> Out.WIRED;
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID -> Out.BLUETOOTH;
            default -> null;
        };
    }

    /** Android 11 and older. */
    @SuppressWarnings("deprecation")
    private void old(Out want) {
        boolean bluetooth = want == Out.BLUETOOTH;
        if (bluetooth != audio.isBluetoothScoOn()) {
            if (bluetooth) audio.startBluetoothSco();
            else audio.stopBluetoothSco();
            audio.setBluetoothScoOn(bluetooth);
        }
        audio.setSpeakerphoneOn(want == Out.SPEAKER);
    }
}
