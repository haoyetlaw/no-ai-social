import { tr } from "./tr";
/** A small store in IndexedDB: things that must outlive the page and don't fit in localStorage. */
export function openStore(name) {
  let db = null;
  const opened = () =>
    (db ||= new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error(tr("This browser can't keep files")));
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kept");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).catch((e) => {
      db = null;
      throw e;
    }));
  const run = async (mode, fn) => {
    const tx = (await opened()).transaction("kept", mode);
    return new Promise((resolve, reject) => {
      const req = fn(tx.objectStore("kept"));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run("readonly", (s) => s.get(key)),
    keys: () => run("readonly", (s) => s.getAllKeys()),
    put: (key, value) => run("readwrite", (s) => s.put(value, key)),
    remove: (key) => run("readwrite", (s) => s.delete(key)),
    clear: () => run("readwrite", (s) => s.clear()),
  };
}
