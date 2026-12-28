/**
 * The post being made, kept on this device, so it isn't lost when the app closes halfway through
 * an upload or a sentence. components/UnfinishedPost.jsx offers it again, and
 * lib/pieces.js sends only what the server doesn't have yet.
 *
 * Posting it, discarding it or logging out deletes it.
 */
import { onForget } from "./cache";
import { openStore } from "./idb";
import { isHere } from "./lastFeed";

const store = openStore("human-unfinished");
const POST = "post";
const FILE = "file:";
/** As long as the server keeps an upload nobody posted. */
const KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const LOCK = "human-unfinished";
/** Told to the page when the kept post is another one now, or gone. */
export const CHANGED = "unfinished-post";

const changed = () => window.dispatchEvent(new Event(CHANGED));

export async function dropUnfinished() {
  await store.clear().catch(() => {});
  changed();
}
onForget(dropUnfinished);

/** Files are written once: the same photo edited again counts as another file. */
const fileKey = (f) => `${FILE}${f.key}:${f.file.size}:${f.file.lastModified}`;

/** Safari can't keep files in a private window, only their bytes, which have to fit in memory. */
const MAX_BYTES = 64 * 1024 * 1024;

async function putFile(key, file) {
  try {
    await store.put(key, file);
  } catch (e) {
    if (file.size > MAX_BYTES) throw e;
    const { name, type, lastModified } = file;
    await store.put(key, { bytes: await file.arrayBuffer(), name, type, lastModified });
  }
}

async function getFile(key) {
  const kept = await store.get(key).catch(() => null);
  if (!kept || kept instanceof Blob) return kept;
  return new File([kept.bytes], kept.name || "file", { type: kept.type, lastModified: kept.lastModified });
}

async function fits(files) {
  const { quota, usage } = (await navigator.storage?.estimate?.()) || {};
  // Leave most of the room for the phone's owner and for everything else the app keeps.
  return !quota || files.reduce((n, f) => n + f.file.size, 0) < (quota - usage) / 3;
}

/** The first words of a post, from wherever it has some. */
export const wordsOf = (post) => [post.title, post.caption, ...(post.poll?.options || [])].map((w) => w?.trim()).find(Boolean) || "";

async function write(owner, { files, steps, ...post }) {
  const all = [...files, ...steps];
  if (!(all.length || wordsOf(post)) || !(await fits(all))) return store.clear();
  const there = new Set(await store.keys());
  const wanted = new Set(all.map(fileKey));
  for (const key of there) if (key !== POST && !wanted.has(key)) await store.remove(key);
  for (const f of all) if (!there.has(fileKey(f))) await putFile(fileKey(f), f.file);
  // Another tab may have logged out while the files were being written.
  if (!isHere(owner)) return store.clear();
  const strip = (list) => list.map(({ file, ...f }) => ({ ...f, stored: fileKey({ ...f, file }) }));
  await store.put(POST, { ...post, owner, at: Date.now(), files: strip(files), steps: strip(steps) });
}

/**
 * Keeps what the open composer has. Only one composer at a time does, over all tabs.
 * save(post) replaces what's kept, drop() deletes it, and stop() ends it. An earlier post stays
 * until this one has something to keep, unless it is that post (`same`). Words alone don't push
 * out a post with photos or videos.
 */
export function keepUnfinished(owner, same) {
  let ours = same;
  let release = () => {};
  let over = false;
  // The browser lets go of the lock by itself when the page closes, however that happens.
  const mine = new Promise((resolve) => {
    if (!navigator.locks || !window.indexedDB) return resolve(false);
    navigator.locks
      .request(LOCK, { ifAvailable: true }, (lock) => {
        resolve(!!lock && !over);
        return lock && !over ? new Promise((r) => (release = r)) : null;
      })
      .catch(() => resolve(false));
  });
  let last = Promise.resolve();
  const next = (work) =>
    (last = last.then(async () => {
      if (!(await mine)) return;
      // A full disk must not get in the way of the post itself.
      await work().catch(() => store.clear().catch(() => {}));
      changed();
    }));
  return {
    save(post) {
      if (over) return;
      next(async () => {
        const files = post.files.length + post.steps.length > 0;
        ours ||= files || (!!wordsOf(post) && !(await store.get(POST))?.files.length);
        if (ours) await write(owner, post);
      });
    },
    drop: () => next(async () => ours && store.clear()),
    stop() {
      over = true;
      last.then(() => release());
    },
  };
}

/** Looks again once nobody is making a post. A page that just closed can take a moment to let go. */
let waiting = false;
function whenFree() {
  if (waiting) return;
  waiting = true;
  navigator.locks
    .request(LOCK, { mode: "shared" }, () => {})
    .catch(() => {})
    .then(() => {
      waiting = false;
      changed();
    });
}

/** What an earlier visit left unfinished: { type, caption, …, files: [{ file, … }], steps }, or null. */
export async function loadUnfinished(owner) {
  if (!navigator.locks || !window.indexedDB) return null;
  // Someone is still making it, here or in another tab.
  if ((await navigator.locks.query()).held.some((l) => l.name === LOCK)) {
    whenFree();
    return null;
  }
  const post = await store.get(POST).catch(() => null);
  if (!post) return null;
  if (post.owner !== owner || Date.now() - post.at > KEEP_MS) {
    await dropUnfinished();
    return null;
  }
  const withFiles = async (list) => (await Promise.all(list.map(async (f) => ({ ...f, file: await getFile(f.stored) })))).filter((f) => f.file);
  const files = await withFiles(post.files);
  return files.length || wordsOf(post) ? { ...post, files, steps: await withFiles(post.steps) } : null;
}
