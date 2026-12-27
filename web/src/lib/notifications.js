import { pushing, startPush, stopPush } from "./webPush";

// What each kind of notification says, how the list groups them, and device notifications.

export const TEXT = {
  like: "liked your post.",
  comment: "commented:",
  reply: "replied to your comment:",
  comment_like: "liked your comment:",
  follow: "started following you.",
  follow_request: "wants to follow you.",
  follow_accept: "accepted your follow request.",
  mention: "mentioned you:",
  tag: "tagged you in a post.",
  repost: "reposted your post.",
  vouch: "vouched that you're a real person.",
  credit: "credited you on a post. Accept to add it to your profile.",
  credit_accept: "accepted your credit.",
  met: "confirmed you met in person.",
  quote: "quoted your post.",
  post: "shared a new post.",
  support_reply: "replied to your ticket:",
  support_status: "updated your ticket:",
};

/** Settings labels, in the groups the settings page shows. */
export const KINDS = [
  ["Your posts", [["like", "Likes"], ["comment", "Comments"], ["reply", "Replies to your comments"], ["comment_like", "Likes on your comments"], ["repost", "Reposts"], ["quote", "Quotes"]]],
  ["People", [["follow", "New followers"], ["follow_request", "Follow requests"], ["follow_accept", "Accepted requests"], ["vouch", "Vouches"], ["met", "Met in person"], ["post", "New posts"]]],
  ["Mentions and credits", [["mention", "Mentions"], ["tag", "Tags in posts"], ["credit", "Credit requests"], ["credit_accept", "Accepted credits"]]],
];
export const KIND_LABEL = Object.fromEntries(KINDS.flatMap(([, ks]) => ks));

/** The filter tabs on the notifications page. Keys match the server's `filter`. */
export const FILTERS = [
  ["all", "All"],
  ["unread", "Unread"],
  ["mentions", "Comments and mentions"],
  ["likes", "Likes"],
  ["people", "People"],
];

/** Kinds that pile up: many people doing the same thing to the same post become one row. */
const GROUPED = new Set(["like", "comment_like", "repost", "follow", "follow_accept", "vouch"]);

export function section(iso) {
  const days = (Date.now() - new Date(iso).getTime()) / 86400000;
  if (days < 1) return "Today";
  if (days < 7) return "This week";
  if (days < 30) return "This month";
  return "Earlier";
}

/**
 * Turns the loaded list into rows: [{ key, section, kind, items: [newest first] }].
 * Items of a grouped kind on the same target in the same time section share one row,
 * placed where the newest of them is.
 */
export function groupNotifications(items) {
  const rows = [];
  const byKey = new Map();
  for (const n of items) {
    const s = section(n.created_at);
    const key = GROUPED.has(n.kind) ? `${s}|${n.kind}|${n.post?.id || ""}|${n.comment?.id || ""}` : n.id;
    const row = byKey.get(key);
    if (row) row.items.push(n);
    else {
      const r = { key, section: s, kind: n.kind, items: [n] };
      byKey.set(key, r);
      rows.push(r);
    }
  }
  return rows;
}

/** "ana", "ana and ben", "ana, ben and 3 others". Distinct people only. */
export function actorNames(items) {
  const names = [...new Set(items.map((n) => n.actor.username))];
  return names.length <= 2 ? [names, 0] : [names.slice(0, 2), names.length - 2];
}

/* ---------- device notifications ---------- */

const DEVICE_KEY = "human.deviceNotifications";

export const deviceSupported = () => typeof window !== "undefined" && "Notification" in window;

/** "on" when allowed in the browser and not turned off here, else "off", "blocked" or "unsupported". */
export function deviceState() {
  if (!deviceSupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  return localStorage.getItem(DEVICE_KEY) === "off" ? "off" : "on";
}

export async function setDevice(on) {
  if (!deviceSupported()) return "unsupported";
  if (on && Notification.permission !== "granted") await Notification.requestPermission();
  localStorage.setItem(DEVICE_KEY, on ? "on" : "off");
  if (deviceState() === "on") await startPush();
  else await stopPush();
  return deviceState();
}

/** Shows a live notification event from the server as a device notification, when wanted. */
export function showDeviceNotification(ev, navigate) {
  // Where pushes work, the service worker shows it.
  if (!ev.push || pushing() || deviceState() !== "on" || !document.hidden) return;
  const who = ev.actor?.display_name || ev.actor?.username || "Someone";
  const text = (TEXT[ev.kind] || "").replace(/:$/, ".");
  try {
    const n = new Notification("Human", { body: `${who} ${text}`, tag: ev.id, icon: "/icons/icon-192.png" });
    n.onclick = () => {
      window.focus();
      navigate(ev.post_id ? `/p/${ev.post_id}` : ev.actor?.username ? `/${ev.actor.username}` : "/activity");
      n.close();
    };
  } catch {
    // Some mobile browsers only allow notifications from a service worker.
  }
}
