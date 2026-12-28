// What the app keeps between pages: the lists you've scrolled through (so going back
// shows them as you left them) and who you follow. Everything here belongs to the person who is
// logged in, so it's emptied when that changes.

const KEEP_MS = 10 * 60 * 1000;

/** name -> { items, next, at, scrollY } */
const kept = new Map();
/** username -> their profile, for Follow buttons */
export const followCache = new Map();

export const keptRaw = (key) => kept.get(key);

/** A remembered list, unless it's too old to show. */
export function keptFresh(key) {
  const k = key && kept.get(key);
  return k && Date.now() - k.at < KEEP_MS ? k : null;
}

export function keep(key, data) {
  kept.set(key, { ...(kept.get(key) || {}), ...data, at: Date.now() });
}

// Feed lists hold { type: "post", post } (or ads); other lists hold the posts themselves.
const postOf = (item) => (item?.type === "post" ? item.post : item);

/** A post changed (liked, saved, edited…): change it in every remembered list too. */
export function patchKept(post) {
  for (const k of kept.values()) {
    k.items = k.items.map((item) => {
      const old = postOf(item);
      if (old?.id !== post.id) return item;
      // Who reposted it is about this place in the list, not about the post.
      const next = { ...old, ...post, reposted_by: old.reposted_by };
      return item.type === "post" ? { ...item, post: next } : next;
    });
  }
}

/** Puts an item back into a list, after the one it used to follow. The list may have reloaded since. */
export function insertAfter(items, item, before) {
  const find = (x) => items.findIndex((i) => x && postOf(i).id === postOf(x).id);
  if (find(item) >= 0) return items;
  const at = find(before) + 1;
  return [...items.slice(0, at), item, ...items.slice(at)];
}

/** A post was deleted: take it out of every remembered list. Returns a function that undoes it. */
export function dropKept(id) {
  const undo = [];
  for (const [key, k] of kept) {
    k.items.forEach((item, i) => {
      if (postOf(item)?.id === id) undo.push([key, item, k.items[i - 1]]);
    });
    k.items = k.items.filter((item) => postOf(item)?.id !== id);
  }
  return () => {
    for (const [key, item, before] of undo) {
      const k = kept.get(key);
      if (k) k.items = insertAfter(k.items, item, before);
    }
  };
}

/** Forget the lists, so they load again (after posting something new). */
export function forgetLists() {
  kept.clear();
}

const forgetters = new Set();
/** Runs `fn` whenever someone logs in or out, for things kept in memory elsewhere. */
export const onForget = (fn) => forgetters.add(fn);

/**
 * What pages keep on this device about the person using it: what they searched for, whose
 * suggestions they hid, how far they got in videos, and uploads that were cut short. Listed here
 * because most pages load only once they're opened, so they may not be there to clean up after themselves.
 */
const PERSONAL = /^(recent_searches|hidden-suggestions|human\.uploads|human:resume:.*)$/;

function forgetPersonal() {
  for (const key of Object.keys(localStorage)) if (PERSONAL.test(key)) localStorage.removeItem(key);
}

/** Forget everything: someone logged in or out. */
export function forgetEverything() {
  kept.clear();
  followCache.clear();
  forgetPersonal();
  forgetters.forEach((fn) => fn());
}
