/**
 * Notifications that arrive while Human is closed: in browsers, and on iPhones and iPads once
 * Human is on the Home Screen. public/sw.js shows them. The Android app has its own (native.js).
 */
import { api } from "./api";
import { onForget } from "./cache";
import { serviceWorker } from "./device";

let on = false;
/** True while pushes reach this browser, so an open page doesn't show the same thing twice. */
export const pushing = () => on;

const supported = () => "PushManager" in window && "Notification" in window;

const toBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Signs this browser up, or refreshes it. The person has already allowed notifications.
 * Resolves to false where pushes can't work; notifications then only come while Human is open.
 */
export async function startPush() {
  if (!supported() || Notification.permission !== "granted") return false;
  try {
    const [worker, { key }] = await Promise.all([serviceWorker(), api("/push/web")]);
    if (!worker || !key) return false;
    const ours = toBytes(key);
    let sub = await worker.pushManager.getSubscription();
    // Signed up with another key, such as before the server was set up again.
    if (sub?.options?.applicationServerKey && !same(new Uint8Array(sub.options.applicationServerKey), ours)) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ||= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ours });
    const { endpoint, keys } = sub.toJSON();
    await api("/push/web", { method: "POST", body: { endpoint, keys } });
    on = true;
  } catch {
    on = false;
  }
  return on;
}

export async function stopPush() {
  on = false;
  if (!supported()) return;
  try {
    const sub = await (await serviceWorker())?.pushManager.getSubscription();
    if (!sub) return;
    await sub.unsubscribe();
    await api("/push/web", { method: "DELETE", body: { endpoint: sub.endpoint } });
  } catch {
    // The address no longer works, so the server forgets it the next time it's used.
  }
}

/** Takes away the notifications about something once the person is looking at it. */
export async function clearSeen(path) {
  const chat = path.match(/^\/messages\/([\w-]+)/)?.[1];
  const about = chat ? (tag) => tag === `chat-${chat}` || tag === `call-${chat}` : path === "/activity" ? (tag) => tag.startsWith("activity-") : null;
  if (!about) return;
  const shown = (await (await serviceWorker())?.getNotifications?.().catch(() => [])) || [];
  shown.filter((n) => about(n.tag)).forEach((n) => n.close());
}

// Notifications name people and chats, so they go when the person they're for logs out.
onForget(async () => {
  const shown = (await (await serviceWorker())?.getNotifications?.().catch(() => [])) || [];
  shown.forEach((n) => n.close());
});

/** The number on the app's icon. */
export const setBadge = (n) => void (n ? navigator.setAppBadge?.(n) : navigator.clearAppBadge?.())?.catch(() => {});
