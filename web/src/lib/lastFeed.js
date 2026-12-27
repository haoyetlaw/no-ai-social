/**
 * What Home showed last time, kept on this device so the app opens with it at once while it asks
 * for what's new. It's one person's, so logging out deletes it (see onForget).
 */
import { hasSession } from "./api";
import { onForget } from "./cache";

const ME = "human.me";
const FEED = "human.lastFeed";
const KEEP = 10;
/** Addresses of photos and videos work for at least 12 hours (api/src/media_links.rs). */
const FRESH_MS = 11.5 * 60 * 60 * 1000;

const read = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
};
const write = (key, value) => {
  // An answer that arrives just after logging out must not bring anything back.
  if (!hasSession()) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    localStorage.removeItem(key); // no room: the app just opens without it
  }
};
onForget(() => [ME, FEED].forEach((key) => localStorage.removeItem(key)));

/** Who was logged in here last, or null. The server still decides whether they are. */
export const lastMe = () => (hasSession() ? read(ME) : null);
export const keepMe = (user) => write(ME, user);

export function lastFeed(user) {
  const kept = read(FEED);
  return kept && kept.owner === user.id && Date.now() - kept.at < FRESH_MS ? kept.items : null;
}

export function keepFeed(user, items) {
  // Someone else may have logged in while this was on its way.
  if (lastMe()?.id !== user.id) return;
  write(FEED, { owner: user.id, at: Date.now(), items: items.filter((i) => i.type === "post").slice(0, KEEP) });
}

const idOf = (item) => item.post && `${item.post.id}-${item.post.reposted_by?.id || ""}`;

/**
 * The new list under what's on screen already, without moving anything someone may be reading:
 * the same posts as they are now, and then the ones that come after them. `fresh` says there are
 * newer ones on top. Null when the two have nothing in common.
 */
export function carryOn(shown, list) {
  const now = new Map(list.map((i) => [idOf(i), i]));
  const last = list.findLastIndex((i) => i.post && shown.some((s) => idOf(s) === idOf(i)));
  if (last < 0) return null;
  const items = shown.map((i) => now.get(idOf(i)) || i);
  const there = new Set(shown.map(idOf));
  return { items: [...items, ...list.slice(last + 1)], fresh: list.slice(0, last).some((i) => i.post && !there.has(idOf(i))) };
}
