/**
 * Words someone typed but hasn't sent: a message in a chat, or a comment. They're kept on this
 * device for a few days, so leaving the page, a dropped connection or the phone closing the app
 * doesn't lose them. Logging out deletes them.
 */
import { useEffect, useState } from "react";
import { onForget } from "./cache";
import { openStore } from "./idb";
import { isHere } from "./lastFeed";

const store = openStore("human-drafts");
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
onForget(() => store.clear().catch(() => {}));

const watching = new Map(); // name → who shows it
const waiting = new Map(); // name → [timer, owner, value]

function write(name) {
  const [timer, owner, value] = waiting.get(name);
  clearTimeout(timer);
  waiting.delete(name);
  // Another tab may have logged out since. Nothing is written for someone who's gone.
  return (value && isHere(owner) ? store.put(name, { owner, value, at: Date.now() }) : store.remove(name)).catch(() => {});
}
// Phones close pages in the background without asking.
document.addEventListener("visibilitychange", () => document.hidden && [...waiting.keys()].forEach(write));
onForget(() => {
  waiting.forEach(([timer]) => clearTimeout(timer));
  waiting.clear();
});

/**
 * Keeps `value` under a name such as "chat:<id>". It's written once the typing pauses, or right
 * away with `now`. An empty one deletes what was there, at once.
 */
export function keepDraft(name, owner, value, { now = !value } = {}) {
  clearTimeout(waiting.get(name)?.[0]);
  waiting.set(name, [now ? 0 : setTimeout(write, 500, name), owner, value]);
  if (now) write(name);
  watching.get(name)?.forEach((fn) => fn(value));
}

export async function draftOf(name, owner) {
  if (waiting.has(name)) return waiting.get(name)[2];
  const kept = await store.get(name).catch(() => null);
  if (!kept) return null;
  if (kept.owner === owner && Date.now() - kept.at < KEEP_MS) return kept.value;
  store.remove(name).catch(() => {});
  return null;
}

/** Drafts nobody came back for. */
async function tidy() {
  for (const name of await store.keys()) {
    const kept = await store.get(name);
    if (kept && Date.now() - kept.at >= KEEP_MS) await store.remove(name);
  }
}
setTimeout(() => tidy().catch(() => {}), 10_000);

/** The names that start with `start`, for things there can be several of. */
export const draftsNamed = (start) => store.keys().then((all) => all.filter((k) => String(k).startsWith(start))).catch(() => []);

/** What's kept under a name, for showing that it's there. */
export function useDraft(name, owner) {
  const [value, setValue] = useState(null);
  useEffect(() => {
    let told = false;
    const on = (v) => {
      told = true;
      setValue(v);
    };
    watching.set(name, (watching.get(name) || new Set()).add(on));
    draftOf(name, owner).then((v) => told || setValue(v));
    return () => {
      told = true;
      watching.get(name)?.delete(on);
      if (!watching.get(name)?.size) watching.delete(name);
    };
  }, [name, owner]);
  return value;
}
