import { pushing, startPush, stopPush } from "./webPush";
import { postPath } from "./links";
import { tr, trn } from "./tr";

// What each kind of notification says, how the list groups them, and device notifications.

export const TEXT = {
  like: tr("liked your post."),
  comment: tr("commented:"),
  reply: tr("replied to your comment:"),
  comment_like: tr("liked your comment:"),
  follow: tr("started following you."),
  follow_request: tr("wants to follow you."),
  follow_accept: tr("accepted your follow request."),
  mention: tr("mentioned you:"),
  tag: tr("tagged you in a post."),
  repost: tr("reposted your post."),
  vouch: tr("vouched that you're a real person."),
  credit: tr("credited you on a post. Accept to add it to your profile."),
  credit_accept: tr("accepted your credit."),
  met: tr("confirmed you met in person."),
  quote: tr("quoted your post."),
  post: tr("shared a new post."),
  ai_disputed: tr("Members think a post of yours may be AI-made. Explain how you made it, and a moderator will decide."),
  ai_cleared: tr("A moderator checked your post and found no sign of AI."),
  support_reply: tr("replied to your ticket:"),
  support_status: tr("updated your ticket:"),
};

/** News about your own post that isn't from another member, so it names nobody. */
export const OWN_NEWS = ["ai_disputed", "ai_cleared"];

/** Settings labels, in the groups the settings page shows. */
export const KINDS = [
  [tr("Your posts"), [["like", tr("Likes")], ["comment", tr("Comments")], ["reply", tr("Replies to your comments")], ["comment_like", tr("Likes on your comments")], ["repost", tr("Reposts")], ["quote", tr("Quotes")]]],
  [tr("People"), [["follow", tr("New followers")], ["follow_request", tr("Follow requests")], ["follow_accept", tr("Accepted requests")], ["vouch", tr("Vouches")], ["met", tr("Met in person")], ["post", tr("New posts")]]],
  [tr("Mentions and credits"), [["mention", tr("Mentions")], ["tag", tr("Tags in posts")], ["credit", tr("Credit requests")], ["credit_accept", tr("Accepted credits")]]],
];
export const KIND_LABEL = Object.fromEntries(KINDS.flatMap(([, ks]) => ks));

/** The filter tabs on the notifications page. Keys match the server's `filter`. */
export const FILTERS = [
  ["all", tr("All")],
  ["unread", tr("Unread")],
  ["mentions", tr("Comments and mentions")],
  ["likes", tr("Likes")],
  ["people", tr("People")],
];

/** Kinds that pile up: many people doing the same thing to the same post become one row. */
const GROUPED = new Set(["like", "comment_like", "repost", "follow", "follow_accept", "vouch"]);

export function section(iso) {
  const days = (Date.now() - new Date(iso).getTime()) / 86400000;
  if (days < 1) return tr("Today");
  if (days < 7) return tr("This week");
  if (days < 30) return tr("This month");
  return tr("Earlier");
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

/**
 * What a live notification event says on a device, and where it leads: { body, url, tag }. The server
 * picks the last two, and counts the people who did the same since the list was last opened.
 */
export function deviceText(ev) {
  const url = ev.url || (ev.post_id ? postPath(ev.post_id, ev.comment_id) : "/activity");
  const tag = ev.tag || `activity-${ev.kind}`;
  const text = (TEXT[ev.kind] || tr("has something new for you.")).replace(/:$/, ".");
  if (OWN_NEWS.includes(ev.kind)) return { body: text, url, tag };
  const name = ev.kind.startsWith("support_") ? tr("Human support") : ev.actor?.username ? `@${ev.actor.username}` : tr("Someone");
  const who = ev.others ? trn(ev.others, "{name} and {n} other", "{name} and {n} others", { name }) : name;
  return { body: `${who} ${text}`, url, tag };
}

/** Shows a live notification event from the server as a device notification, when wanted. */
export function showDeviceNotification(ev, navigate) {
  // Where pushes work, the service worker shows it.
  if (!ev.push || pushing() || deviceState() !== "on" || !document.hidden) return;
  const { body, url, tag } = deviceText(ev);
  try {
    const n = new Notification("Human", { body, tag, icon: "/icons/icon-192.png" });
    n.onclick = () => {
      window.focus();
      navigate(url);
      n.close();
    };
  } catch {
    // Some mobile browsers only allow notifications from a service worker.
  }
}

/* ---------- quiet hours ---------- */

/** The time zone this device is in, such as "Asia/Kuala_Lumpur". */
export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Whether this person wants nothing to pop up now: paused, or in their quiet hours. As `is_quiet` in the database. */
export function isQuiet(user, now = new Date()) {
  if (user.notify_paused_until && new Date(user.notify_paused_until) > now) return true;
  const { quiet_from: from, quiet_to: to } = user;
  if (from == null) return false;
  const minute = now.getHours() * 60 + now.getMinutes();
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}
