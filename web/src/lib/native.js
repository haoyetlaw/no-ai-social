/**
 * Glue for the Android app (Capacitor). In a normal browser every helper here is a no-op or
 * falls back to the web way, and the plugin code is never downloaded.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { api } from "./api";

export const isNative = Capacitor.isNativePlatform();

/** The app's own plugin: android/app/src/main/java/app/human/social/HumanAppPlugin.java */
const HumanApp = registerPlugin("HumanApp");

let started = false;

/**
 * Wires up the Android back button, notification taps and the status bar colour.
 * `navigate` is react-router's, so links from notifications open without a reload.
 */
export async function startNative(navigate) {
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
  PushNotifications.addListener("registration", ({ value }) => {
    api("/push/devices", { method: "POST", body: { token: value, platform: "android" } }).catch(() => {});
  });

  syncSystemBars();
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", syncSystemBars);
  new MutationObserver(syncSystemBars).observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });

  SplashScreen.hide().catch(() => {});
}

/** Matches the strip behind Android's status bar to the page background. */
function syncSystemBars() {
  const bg = getComputedStyle(document.body).backgroundColor;
  const m = bg.match(/\d+(\.\d+)?/g);
  if (!m || m.length < 3) return;
  const [r, g, b] = m.map(Number);
  const hex = "#" + [r, g, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("");
  const dark = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
  HumanApp.setSystemBars({ color: hex, dark }).catch(() => {});
}

/**
 * Asks for permission to show notifications and registers this phone for pushes, once per
 * sign-in. Does nothing when the server or this build has push turned off.
 */
export async function enablePush() {
  if (!isNative) return;
  try {
    const [{ push }, status] = await Promise.all([HumanApp.get(), api("/push/status")]);
    if (!push || !status.enabled) return;
    const { PushNotifications } = await import("@capacitor/push-notifications");
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") {
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== "granted") return;
    await PushNotifications.register();
  } catch {
    // Push is a nice-to-have: the app works the same without it.
  }
}

/**
 * Shares a link with Android's share sheet (WhatsApp, Messages and so on).
 * Returns false when there's no system share sheet, so the caller can copy the link instead.
 */
export async function shareOut({ title, text, url }) {
  if (isNative) {
    const { Share } = await import("@capacitor/share");
    try {
      await Share.share({ title, text, url, dialogTitle: "Share" });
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
