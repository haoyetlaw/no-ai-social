/**
 * How much mobile data the app may use. By itself it uses less on a slow connection or when the
 * phone is set to save data, and Settings > Data use can turn that on or off for good.
 *
 * Using less means: smaller photos and videos, videos in the feed wait for a tap, only the next
 * short is fetched ahead, and photos in encrypted chats open when they're tapped. What someone
 * opens themselves always comes in full.
 */
import { useRef, useSyncExternalStore } from "react";
import { playsItself } from "./a11y";

const KEY = "human:data";
const line = navigator.connection; // not in Safari and Firefox

let chosen = "auto";
try {
  chosen = localStorage.getItem(KEY) || "auto";
} catch {
  /* private mode */
}

/** "auto", "less" or "full". */
export const dataUse = () => chosen;

/** Whether the phone or the connection asks for less by itself. False where the browser can't tell. */
export const seemsSlow = () => !!line && (line.saveData || /^(slow-2g|2g|3g)$/.test(line.effectiveType || ""));

export const usesLess = () => chosen === "less" || (chosen === "auto" && seemsSlow());

const watching = new Set();
const tell = () => watching.forEach((fn) => fn());
line?.addEventListener?.("change", tell);

export function setDataUse(to) {
  chosen = to;
  try {
    if (to === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, to);
  } catch {
    /* it still counts until the page closes */
  }
  tell();
}

const watch = (fn) => {
  watching.add(fn);
  return () => watching.delete(fn);
};
export const useUsesLess = () => useSyncExternalStore(watch, usesLess);

/** Videos in the feed start by themselves. Shorts and stories always may: someone went there to watch. */
export const feedPlaysItself = () => playsItself() && !usesLess();

/**
 * The address of a photo or video that fits: the 480p video or the small photo when using less,
 * otherwise the full one. Small photos, and videos from before there were smaller versions, only have that.
 */
export function rightSize(media, less = usesLess()) {
  const small = less && media?.variants?.at(-1)?.url;
  return small || media?.url;
}

/**
 * The same for something on the page, or nothing until `on`. It keeps the size it started with:
 * a connection that turns slow must not make a video that's playing start over.
 */
export function useRightSize(media, on = true) {
  const kept = useRef(null);
  if (on && kept.current?.full !== media?.url) kept.current = { full: media?.url, url: rightSize(media) };
  return on ? kept.current?.url : undefined;
}

/**
 * Runs `fn` once the photos on the screen are there, so things fetched ahead don't make them wait.
 * Gives back a function that calls it off.
 */
export function whenQuiet(fn, after = 1500) {
  const latest = Date.now() + 25_000;
  const waitsFor = (img) => {
    if (img.complete) return false;
    const r = img.getBoundingClientRect();
    return r.width > 0 && r.top < window.innerHeight && r.bottom > 0;
  };
  let t = setTimeout(function look() {
    const busy = document.readyState !== "complete" || [...document.images].some(waitsFor);
    if (busy && Date.now() < latest) t = setTimeout(look, 1000);
    else fn();
  }, after);
  return () => clearTimeout(t);
}
