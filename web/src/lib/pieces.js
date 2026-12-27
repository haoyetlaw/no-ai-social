/**
 * Sends a big file in pieces, so it goes on where it stopped after the connection drops, or when
 * the same file is picked again after the app closed. The server's half is
 * api/src/routes/uploads.rs.
 */
import { api } from "./api";
import { onForget } from "./cache";
import { retryable, send, sleep } from "./sending";

/** Smaller files are sent in one go: starting over costs them little. */
export const WORTH_PIECES = 8 * 1024 * 1024;
/** Without a connection for this long, it stops and offers "Try again", which also goes on where it was. */
const GIVE_UP_MS = 10 * 60 * 1000;

/** An abort with this reason stops the sending but keeps what arrived. */
export const KEEP = new DOMException("Paused", "AbortError");

const KEPT = "human.uploads"; // { mark of a file: id of its upload }
const MAX_KEPT = 30;
/** Encrypted files are new every time and only live in this page. */
const inPage = new WeakMap();
/** Uploads being sent right now. The same file picked twice becomes two uploads. */
const sending = new Set();

const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEPT)) || {};
  } catch {
    return {};
  }
};
const write = (all) => {
  try {
    localStorage.setItem(KEPT, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_KEPT))));
  } catch {
    // No room: this upload just can't go on after the app closes.
  }
};
onForget(() => localStorage.removeItem(KEPT));

/** The same file gives the same mark: its size, name and a sample from three places in it. */
async function markOf(file) {
  if (!crypto.subtle || !file.name) return null;
  const sample = 64 * 1024;
  const places = [0, Math.floor(file.size / 2), Math.max(0, file.size - sample)];
  const about = new Blob([...places.map((at) => file.slice(at, at + sample)), `${file.size} ${file.type} ${file.name}`]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await about.arrayBuffer()));
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Resolves with { answer, done }: the server's answer, as for an upload in one go, and a function
 * to call once the file needs no going on with (it's converted, or refused).
 * onBytes(sent, total) follows the sending. onWait(share sent) says the connection is gone for now.
 */
export async function sendInPieces(file, { signal, sealed, onBytes, onWait }) {
  let mark = sealed ? null : await markOf(file);
  let id = inPage.get(file) || (mark && read()[mark]);
  if (sending.has(id)) id = mark = null;
  let sent = 0;
  const remember = (to) => {
    sending.add(to);
    id = to;
    inPage.set(file, to);
    if (mark) write({ ...read(), [mark]: to });
  };
  const forget = () => {
    inPage.delete(file);
    if (!mark) return;
    const { [mark]: _, ...rest } = read();
    write(rest);
  };

  /** Tries until it works, it's refused, or the connection has been gone for too long. */
  const insist = async (step) => {
    let since = 0;
    for (let n = 0; ; n++) {
      try {
        return await step();
      } catch (e) {
        if (!retryable(e)) throw e;
        since ||= Date.now();
        if (Date.now() - since > GIVE_UP_MS) throw e;
        onWait(sent / file.size);
        await sleep(Math.min(1000 * 2 ** n, 20_000), signal, { online: true });
      }
    }
  };
  const start = async () => {
    const up = await insist(() => api("/uploads", { method: "POST", body: { name: file.name, type: file.type, size: file.size, sealed }, signal }));
    remember(up.id);
    return up;
  };
  const where = async () => {
    if (!id) return start();
    sending.add(id);
    try {
      return await insist(() => api(`/uploads/${id}`, { signal }));
    } catch (e) {
      if (e.status !== 404) throw e;
      return start(); // it was left for too long, and the server has let go of it
    }
  };

  try {
    let up = await where();
    while (up.next < up.pieces) {
      const from = up.next * up.piece_size;
      const piece = file.slice(from, from + up.piece_size);
      sent = from;
      onBytes(from, file.size);
      const { id: to, next } = up;
      up = await insist(() => send(`/uploads/${to}/${next}`, piece, { signal, onBytes: (n) => onBytes(from + Math.min(n, piece.size), file.size) }));
    }
    sent = file.size;
    onBytes(file.size, file.size);
    const answer = await insist(() => api(`/uploads/${up.id}/finish?wait=3`, { method: "POST", signal }));
    return { answer, done: forget };
  } catch (e) {
    const stopped = e.name === "AbortError";
    if ((stopped && signal?.reason !== KEEP) || (!stopped && !retryable(e))) {
      forget();
      // The server would drop it by itself after a day; this only frees the space sooner.
      if (id) api(`/uploads/${id}`, { method: "DELETE" }).catch(() => {});
    }
    throw e;
  } finally {
    sending.delete(id);
  }
}
