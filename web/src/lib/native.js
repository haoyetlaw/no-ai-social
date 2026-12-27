/**
 * Glue for the Android app (Capacitor). In a normal browser every helper here is a no-op or
 * falls back to the web way, and the plugin code is never downloaded.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { api } from "./api";
import { onForget } from "./cache";
import { level as LEVEL } from "./android-level.json";
import { isApple, isInstalled } from "./device";
import { live } from "./live";
import { tr } from "./tr";

export const isNative = Capacitor.isNativePlatform();

/** The app's own plugin: android/app/src/main/java/app/human/social/HumanAppPlugin.java */
const HumanApp = registerPlugin("HumanApp");

let started = false;

/** What the browser says when an installed app is older than the website it opened. */
const outdated = (e) => e?.code === "UNIMPLEMENTED";

/**
 * Wires up the Android back button, notification taps, the status bar colour and the way back
 * from signing in with Google.
 * `navigate` is react-router's, so links from notifications open without a reload.
 * `onSignIn` gets the server's answer once a browser sign-in is finished, `onSignInError` a message.
 */
export async function startNative({ navigate, onSignIn, onSignInError }) {
  if (!isNative || started) return;
  started = true;
  const [{ App }, { SplashScreen }, { PushNotifications }] = await Promise.all([
    import("@capacitor/app"),
    import("@capacitor/splash-screen"),
    import("@capacitor/push-notifications"),
  ]);

  // Back goes back a page; on the first page it leaves the app like other Android apps.
  // An open dialog, viewer or camera closes first: they all close on Escape.
  App.addListener("backButton", ({ canGoBack }) => {
    const all = document.querySelectorAll('[role="dialog"], [role="alertdialog"], .modal-backdrop, .camera, .story-viewer');
    const open = all[all.length - 1]; // the one on top
    if (open) {
      const target = open.contains(document.activeElement) ? document.activeElement : open;
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return;
    }
    if (canGoBack && window.history.length > 1) window.history.back();
    else App.minimizeApp();
  });

  // Tapping a notification opens what it's about.
  PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
    const url = notification?.data?.url;
    if (typeof url === "string" && url.startsWith("/")) navigate(url);
  });
  PushNotifications.addListener("registration", async ({ value }) => {
    localStorage.setItem(PUSH_TOKEN, value);
    // Newer apps show a ringing screen for calls. Older ones need an ordinary notification.
    // The same goes for messages that can be answered from the notification.
    const level = await appLevel();
    api("/push/devices", { method: "POST", body: { token: value, platform: "android", rings: level >= 2, replies: level >= 3 } }).catch(() => {});
  });

  HumanApp.addListener("signIn", async ({ code, verifier }) => {
    try {
      onSignIn(await api("/auth/app/finish", { method: "POST", body: { code, verifier } }));
    } catch (e) {
      onSignInError(e.message);
    }
  });

  // Android cuts the connection of an app in the background without telling it.
  let left = 0;
  App.addListener("pause", () => { left = Date.now(); });
  App.addListener("resume", () => { if (Date.now() - left > 15000) live.wake(); });

  syncSystemBars();
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", syncSystemBars);
  new MutationObserver(syncSystemBars).observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });

  SplashScreen.hide().catch(() => {});
}

/** Matches the strip behind Android's status bar to the page background. */
function syncSystemBars() {
  // The colour is on <html>; <body> is see-through, which would come out as black.
  const rgba = [document.body, document.documentElement]
    .map((el) => (getComputedStyle(el).backgroundColor.match(/\d+(\.\d+)?/g) || []).map(Number))
    .find((c) => c.length >= 3 && c[3] !== 0);
  if (!rgba) return;
  const [r, g, b] = rgba;
  const hex = "#" + [r, g, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("");
  const dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
  HumanApp.setSystemBars({ color: hex, dark }).catch(() => {});
}

/** Which version of the app's own part is installed. The first ones didn't say. */
const appLevel = () => HumanApp.get().then((i) => i.level || 1, () => LEVEL);

/** Where new versions of the app are published. */
export const DOWNLOAD_URL = import.meta.env.VITE_ANDROID_DOWNLOAD_URL || "https://github.com/haoyetlaw/no-ai-social/releases/tag/android-latest";

/** Whether the installed app is older than what this website can use (android-level.json). */
export const updateAvailable = async () => isNative && (await appLevel()) < LEVEL;

/**
 * Opens the phone's browser to sign in with Google, which Google refuses inside apps like this
 * one. The browser hands back to the app, and the "signIn" listener above finishes the job.
 */
export async function startGoogleSignIn() {
  try {
    await HumanApp.startGoogleSignIn();
  } catch (e) {
    throw outdated(e) ? new Error(tr("Update the Human app to sign in with Google, or use your email")) : e;
  }
}

/* ---------- push notifications ---------- */

const PUSH_OFF = "human.pushOff";
const PUSH_TOKEN = "human.pushToken";

/** What people see and can tune one by one in Android's settings. Ids match api/src/push.rs. */
const CHANNELS = [
  { id: "messages", name: tr("Messages"), description: tr("New chat messages"), importance: 4, vibration: true },
  { id: "calls", name: tr("Calls"), description: tr("Someone is calling you"), importance: 5, vibration: true },
  { id: "activity", name: tr("Activity"), description: tr("Likes, comments, follows and mentions"), importance: 3 },
];

export async function createChannels() {
  const { PushNotifications } = await import("@capacitor/push-notifications");
  await Promise.all(CHANNELS.map((c) => PushNotifications.createChannel(c)));
}

/** Asks Android to allow notifications, if it hasn't been asked. Resolves to whether they are. */
export async function askToNotify() {
  const { PushNotifications } = await import("@capacitor/push-notifications");
  return (await PushNotifications.requestPermissions()).receive === "granted";
}

/**
 * "on", "off" (turned off here), "ask" (Android hasn't asked yet), "blocked" (in Android's
 * settings) or "unavailable" (the server or this build has no Firebase setup).
 */
export async function pushState() {
  try {
    const [{ push }, status] = await Promise.all([HumanApp.get(), api("/push/status")]);
    if (!push || !status.enabled) return "unavailable";
    const { PushNotifications } = await import("@capacitor/push-notifications");
    const { receive } = await PushNotifications.checkPermissions();
    if (receive === "denied") return "blocked";
    if (localStorage.getItem(PUSH_OFF)) return "off";
    return receive === "granted" ? "on" : "ask";
  } catch {
    return "unavailable";
  }
}

/**
 * Asks for permission to show notifications and registers this phone for pushes, once per
 * sign-in. Does nothing when push was turned off on this phone, or isn't set up.
 */
export async function enablePush() {
  if (!isNative) return;
  try {
    const state = await pushState();
    if (state !== "on" && state !== "ask") return;
    const { PushNotifications } = await import("@capacitor/push-notifications");
    if (state === "ask") {
      const { receive } = await PushNotifications.requestPermissions();
      if (receive !== "granted") return;
    }
    await createChannels();
    await PushNotifications.register();
  } catch {
    // Push is a nice-to-have: the app works the same without it.
  }
}

/** Turns pushes to this phone on or off, and returns the new state. */
export async function setPush(on) {
  if (on) {
    localStorage.removeItem(PUSH_OFF);
    await enablePush();
  } else {
    const token = localStorage.getItem(PUSH_TOKEN);
    if (token) await api(`/push/devices/${encodeURIComponent(token)}`, { method: "DELETE" });
    localStorage.setItem(PUSH_OFF, "1");
    localStorage.removeItem(PUSH_TOKEN);
  }
  return pushState();
}

export const openNotificationSettings = () => HumanApp.openNotificationSettings();

/** Takes away the notifications about something once the person is looking at it. */
export async function clearNotificationsFor(path) {
  if (!isNative) return;
  const chat = path.match(/^\/messages\/([\w-]+)/)?.[1];
  const about = chat ? (tag) => tag === `chat-${chat}` || tag === `call-${chat}` : path === "/activity" ? (tag) => tag.startsWith("activity-") : null;
  if (!about) return;
  try {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    const { notifications } = await PushNotifications.getDeliveredNotifications();
    const seen = notifications.filter((n) => about(n.tag || ""));
    if (seen.length) await PushNotifications.removeDeliveredNotifications({ notifications: seen });
  } catch {
    // They can still be swiped away.
  }
}

// They name people and chats, and a reply typed in one is sent by whoever is logged in by then. So
// none stays behind when the person they're for logs out.
onForget(async () => {
  if (!isNative) return;
  const { PushNotifications } = await import("@capacitor/push-notifications");
  await PushNotifications.removeAllDeliveredNotifications().catch(() => {});
});

/* ---------- saving files ---------- */

const PIECE = 1024 * 1024;

const toBase64 = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result.slice(r.result.indexOf(",") + 1));
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

/**
 * Saves a file to the device. A browser downloads it; Android's web view ignores downloads, so
 * the app writes it to the Downloads folder itself. Resolves to false if the person cancelled.
 */
export async function saveFile(blob, name) {
  if (!isNative) {
    // On the iPhone's Home Screen a download opens over the app with no way back. The share sheet
    // has Save to Files and Save Image.
    const file = isApple && isInstalled && new File([blob], name, { type: blob.type || "application/octet-stream" });
    if (file && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return true;
      } catch (e) {
        if (e?.name === "AbortError") return false;
        // Too long after the tap: download it after all.
      }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return true;
  }
  let id;
  try {
    ({ id } = await HumanApp.saveStart({ name, mime: blob.type || "application/octet-stream" }));
  } catch (e) {
    if (e?.code === "CANCELLED") return false;
    throw outdated(e) ? new Error(tr("Update the Human app to download files")) : e;
  }
  try {
    for (let at = 0; at < blob.size; at += PIECE) {
      await HumanApp.saveWrite({ id, data: await toBase64(blob.slice(at, at + PIECE)) });
    }
  } catch (e) {
    HumanApp.saveEnd({ id, discard: true }).catch(() => {});
    throw e;
  }
  await HumanApp.saveEnd({ id });
  return true;
}

/**
 * Shares a link with Android's share sheet (WhatsApp, Messages and so on).
 * Returns false when there's no system share sheet, so the caller can copy the link instead.
 */
export async function shareOut({ title, text, url }) {
  if (isNative) {
    const { Share } = await import("@capacitor/share");
    try {
      await Share.share({ title, text, url, dialogTitle: tr("Share") });
      return true;
    } catch (e) {
      // Closing the sheet isn't an error.
      if (/cancel/i.test(e?.message || "")) return true;
      return false;
    }
  }
  if (navigator.share) {
    try {
      await navigator.share({ title, text, url });
      return true;
    } catch (e) {
      return e?.name === "AbortError";
    }
  }
  return false;
}

/** Whether the phone's own camera app should be used instead of the in-page camera. */
export function prefersPhoneCamera() {
  // Android only lets a web page use the camera over https. On a home server reached by
  // http://192.168..., the phone's camera app still works.
  return isNative && !window.isSecureContext;
}

/** Opens the phone's camera app and returns the photo as a File, or null if cancelled. */
export async function takeNativePhoto() {
  const { Camera } = await import("@capacitor/camera");
  try {
    const shot = await Camera.takePhoto({ quality: 92, correctOrientation: true });
    if (!shot?.webPath) return null;
    const blob = await (await fetch(shot.webPath)).blob();
    return new File([blob], `human-${Date.now()}.jpg`, { type: blob.type || "image/jpeg" });
  } catch (e) {
    if (/cancel/i.test(e?.message || "")) return null;
    throw e;
  }
}
