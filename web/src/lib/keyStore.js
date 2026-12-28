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
    // Without onabort, a full disk would leave everyone waiting forever.
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

/** Null or undefined when there is nothing. */
export async function load(key) {
  const look = () => store("readonly", (s) => s.get(key));
  try {
    // Browsers sometimes fail to read once, Safari above all. That isn't the same as having no key.
    return await look().catch((e) => {
      if (!window.indexedDB) throw e;
      return new Promise((r) => setTimeout(r, 300)).then(look);
    });
  } catch {
    return memory.get(key);
  }
}

/** Resolves to false when it could only be kept in memory. */
export async function save(key, value) {
  return (await change(key, () => value)).saved;
}

/**
 * Replaces what's there with fn(what's there), in one go, so nothing that couldn't be read a moment
 * ago is written over. Resolves to { value, saved }: saved is false when it's only kept in memory.
 */
export async function change(key, fn) {
  let value;
  try {
    await store("readwrite", (s) => {
      const req = s.get(key);
      req.onsuccess = () => s.put((value = fn(req.result)), key);
    });
    return { value, saved: true };
  } catch {
    value = fn(memory.get(key));
    memory.set(key, value);
    return { value, saved: false };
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

/* ---------- Other tabs ---------- */

const NEWS = "e2ee-keys-news";
/** Tells this browser's other tabs that the keys here changed. `restored`: older messages can be read. */
export const tellTabs = (restored = false) => localStorage.setItem(NEWS, `${restored ? "restored" : "changed"} ${Date.now()} ${Math.random()}`);
/** Calls fn({ restored }) when another tab changed the keys. */
export const onOtherTab = (fn) => window.addEventListener("storage", (e) => e.key === NEWS && e.newValue && fn({ restored: e.newValue.startsWith("restored") }));

export const enc = (s, bytes) => s.to_base64(bytes, s.base64_variants.ORIGINAL);
export const dec = (s, text) => s.from_base64(text, s.base64_variants.ORIGINAL);
