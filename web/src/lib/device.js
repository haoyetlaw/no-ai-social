/**
 * What kind of phone or tablet this is, and what the page needs to feel at home on it.
 * Mostly for iPhones and iPads, where Human is installed with Safari's "Add to Home Screen".
 */
import { Capacitor } from "@capacitor/core";

const ua = navigator.userAgent;
/** False inside the Android app. */
export const isWeb = !Capacitor.isNativePlatform();
// iPads say they're Macs. No Mac has a touch screen.
export const isApple = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
export const isHandheld = isApple || /Android/.test(ua);

/** Safari, and every browser on iPhones: they all run on its engine. */
const isSafariEngine = /AppleWebKit\//.test(ua) && !/Chrome\//.test(ua);

/** Opened from the Home Screen (or as a desktop web app) instead of in a browser tab. */
/** Only a finger to point with, so the keyboard is on the screen too. */
export const touchOnly = () => matchMedia("(hover: none) and (pointer: coarse)").matches;
export const isInstalled = isWeb && (navigator.standalone === true || matchMedia("(display-mode: standalone)").matches);

/** The small browser inside Instagram, TikTok and so on, which can't add to the Home Screen. */
export const inAnotherApp = isApple && !isInstalled && (!/Safari\//.test(ua) || /FBAN|FBAV|Instagram|TikTok|musical_ly|Snapchat|Line\//.test(ua));

/** Set up before the first paint. */
export function setUpDevice() {
  const root = document.documentElement;
  if (isApple) {
    // Lets the page reach the edges of the screen and makes env(safe-area-inset-*) real. The
    // Android app is left alone: it keeps the page clear of the edges itself.
    document.querySelector('meta[name="viewport"]').content += ", viewport-fit=cover";
  }
  if (isInstalled) root.classList.add("installed");
  if (isSafariEngine) root.classList.add("safari");
  followKeyboard(root);
  startServiceWorker();
}

const TYPED_IN = "input, textarea, [contenteditable]";

/**
 * On phones the keyboard covers the page instead of making it shorter. While it's open, <html>
 * has the class "keyboard", and --seen-top and --seen-height say which part can still be seen.
 */
function followKeyboard(root) {
  const seen = window.visualViewport;
  if (!seen) return;
  const measure = () => {
    const covered = window.innerHeight - seen.height;
    // Zooming in also makes the visible part smaller.
    const open = covered > 120 && seen.scale < 1.05 && !!document.activeElement?.matches(TYPED_IN);
    root.classList.toggle("keyboard", open);
    if (!open) return;
    root.style.setProperty("--seen-top", `${Math.max(0, seen.offsetTop)}px`);
    root.style.setProperty("--seen-height", `${seen.height}px`);
  };
  seen.addEventListener("resize", measure);
  seen.addEventListener("scroll", measure);
}

let started = null;

function startServiceWorker() {
  if (!isWeb || !("serviceWorker" in navigator) || import.meta.env.DEV) return;
  started = navigator.serviceWorker.register("/sw.js").then(
    running,
    () => null // a private window, or a site without https: everything else still works
  );
}

/** Waits until it runs. `navigator.serviceWorker.ready` would wait forever if it couldn't be set up. */
function running(registration) {
  const worker = registration?.installing || registration?.waiting;
  if (registration?.active || !worker) return registration?.active ? registration : null;
  return new Promise((resolve) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") resolve(registration);
      if (worker.state === "redundant") resolve(null);
    });
  });
}

/** The running service worker (public/sw.js), or null where there is none. */
export const serviceWorker = () => started || Promise.resolve(null);

/** Keeps the screen on, such as during a call. Returns a function that lets it sleep again. */
export function keepAwake() {
  let lock = null;
  let over = false;
  // The phone takes the lock back whenever the page is hidden.
  const ask = async () => {
    if (over || document.hidden) return;
    try {
      const got = await navigator.wakeLock?.request("screen");
      if (over) got?.release();
      else lock = got;
    } catch {
      // Low battery, or not supported.
    }
  };
  ask();
  document.addEventListener("visibilitychange", ask);
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", ask);
    lock?.release().catch(() => {});
  };
}

/** iPhones show a video as an empty box until it plays, unless the address asks for a moment in it. */
export const firstFrame = (url) => (isApple && url && !url.includes("#") ? `${url}#t=0.001` : url);
