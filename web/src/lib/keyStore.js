/**
 * Where this browser keeps its chat keys: IndexedDB, or memory when that isn't available.
 * Also loads libsodium, which everything that touches keys needs.
 */
let sodiumP = null;
/** libsodium is ~200 KB, so it loads the first time a chat needs it. */
export const sodium = () =>
  (sodiumP ||= import("libsodium-wrappers").then(async (m) => {
    const s = m.default || m;
    await s.ready;
    return s;
  }));

/* ---------- Key storage (IndexedDB, falling back to memory) ---------- */

const DB = "human-e2ee";
const STORE = "keys";
const memory = new Map();

function idb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error("no indexedDB"));
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function store(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

/** Null or undefined when there is nothing. */
export async function load(key) {
  try {
    return await store("readonly", (s) => s.get(key));
  } catch {
    return memory.get(key);
  }
}

/** Resolves to false when it could only be kept in memory. */
export async function save(key, value) {
  try {
    await store("readwrite", (s) => s.put(value, key));
    return true;
  } catch {
    memory.set(key, value);
    return false;
  }
}

export async function forget(key) {
  memory.delete(key);
  try {
    await store("readwrite", (s) => s.delete(key));
  } catch {
    /* nothing stored */
  }
}

/** Two tabs opened at once must not each make a key: the second would replace the first. */
export const oneAtATime = (name, fn) => (navigator.locks ? navigator.locks.request(name, fn) : fn());

export const enc = (s, bytes) => s.to_base64(bytes, s.base64_variants.ORIGINAL);
export const dec = (s, text) => s.from_base64(text, s.base64_variants.ORIGINAL);
