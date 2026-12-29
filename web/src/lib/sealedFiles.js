/**
 * Photos, videos and voice messages in end-to-end encrypted chats.
 *
 * The browser encrypts each file with its own random key (libsodium's secretstream:
 * XChaCha20-Poly1305 in chunks, so big files never sit in memory twice and can't be cut
 * short or reordered unnoticed). The key travels inside the sealed message. The server can't
 * convert what it can't read, so this also does what the server does for other uploads:
 * shrink photos, drop location data and make a cover for videos.
 */
import { onForget } from "./cache";
import { sodium } from "./e2ee";
import { usesLess } from "./data";
import { kindOf, upload } from "./upload";
import { tr } from "./tr";

const CHUNK = 256 * 1024;
export const MAX_SEALED_FILE = 100 * 1024 * 1024;
const PHOTO_MAX_SIDE = 2048;
/** When using less data: still sharp on any phone, in about half the bytes. */
const PHOTO_LESS_SIDE = 1440;
const COVER_MAX_SIDE = 320;
/** Types we show or play. Anything else a sender claims is only offered as a download. */
const TYPES = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm|quicktime)|audio\/(mp4|webm|ogg|mpeg))$/;

const b64 = (s) => s.base64_variants.ORIGINAL;

/** Encrypts a Blob. Resolves with { blob, key }. */
export async function encryptFile(file) {
  const s = await sodium();
  const key = s.crypto_secretstream_xchacha20poly1305_keygen();
  const { state, header } = s.crypto_secretstream_xchacha20poly1305_init_push(key);
  const parts = [header];
  for (let at = 0; at < file.size; at += CHUNK) {
    const bytes = new Uint8Array(await file.slice(at, at + CHUNK).arrayBuffer());
    const last = at + CHUNK >= file.size;
    const tag = last ? s.crypto_secretstream_xchacha20poly1305_TAG_FINAL : s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE;
    parts.push(s.crypto_secretstream_xchacha20poly1305_push(state, bytes, null, tag));
  }
  return { blob: new Blob(parts, { type: "application/octet-stream" }), key: s.to_base64(key, b64(s)) };
}

/** Decrypts what encryptFile made. Throws when anything was changed, cut off or added. */
export async function decryptFile(blob, key, type) {
  const s = await sodium();
  const HEADER = s.crypto_secretstream_xchacha20poly1305_HEADERBYTES;
  const step = CHUNK + s.crypto_secretstream_xchacha20poly1305_ABYTES;
  const header = new Uint8Array(await blob.slice(0, HEADER).arrayBuffer());
  const state = s.crypto_secretstream_xchacha20poly1305_init_pull(header, s.from_base64(key, b64(s)));
  const parts = [];
  let done = false;
  for (let at = HEADER; at < blob.size; at += step) {
    const r = s.crypto_secretstream_xchacha20poly1305_pull(state, new Uint8Array(await blob.slice(at, at + step).arrayBuffer()));
    if (!r || done) throw new Error(tr("That file was changed on the way"));
    parts.push(r.message);
    done = r.tag === s.crypto_secretstream_xchacha20poly1305_TAG_FINAL;
  }
  if (!done) throw new Error(tr("That file is incomplete"));
  return new Blob(parts, { type: TYPES.test(type) ? type : "application/octet-stream" });
}

/* ---------- Opened files, kept while the app is open ---------- */

const CACHE_BYTES = 150 * 1024 * 1024;
const cache = new Map(); // storage url -> Promise<Blob>, least recently used first
const sizes = new Map();
onForget(() => {
  cache.clear();
  sizes.clear();
});

function remember(url, job, size) {
  cache.delete(url);
  cache.set(url, job);
  sizes.set(url, size);
  let total = [...sizes.values()].reduce((a, b) => a + b, 0);
  for (const old of cache.keys()) {
    if (total <= CACHE_BYTES || old === url) break;
    total -= sizes.get(old);
    cache.delete(old);
    sizes.delete(old);
  }
}

async function fetchAndDecrypt(url, media, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(res.status === 404 ? tr("This file is gone") : tr("Couldn't download this file"));
  const total = Number(res.headers.get("content-length")) || media.size;
  let blob;
  if (res.body && total > 1024 * 1024) {
    const parts = [];
    let got = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress?.(Math.min(1, got / total));
    }
    blob = new Blob(parts);
  } else blob = await res.blob();
  return decryptFile(blob, media.key, media.type);
}

/** Whether a file is here already, so showing it costs nothing. */
export const isOpen = (m) => cache.has(m.attachment_url);

/** The decrypted file of a sealed message, downloaded once. */
export function openFile(m, onProgress) {
  const url = m.attachment_url;
  const hit = cache.get(url);
  if (hit) {
    remember(url, hit, sizes.get(url));
    return hit;
  }
  const job = fetchAndDecrypt(url, m.media, onProgress);
  remember(url, job, m.media.size || 0);
  job.catch(() => {
    cache.delete(url);
    sizes.delete(url);
  });
  return job;
}

/* ---------- Getting files ready ---------- */

const toBlob = (canvas, type, q) => new Promise((r) => canvas.toBlob(r, type, q));

function draw(source, w, h, max, background) {
  const scale = Math.min(1, max / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Redraws a photo, which shrinks it and leaves its location and camera details behind. */
async function preparePhoto(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(tr("This browser can't open that photo. Save it as a JPEG and try again"));
  }
  try {
    // Redrawing would freeze an animated GIF, and GIFs don't carry a location.
    if (/gif$/i.test(file.type)) return { file, type: "image/gif", w: bmp.width, h: bmp.height };
    const canvas = draw(bmp, bmp.width, bmp.height, usesLess() ? PHOTO_LESS_SIDE : PHOTO_MAX_SIDE, "#fff");
    const blob = await toBlob(canvas, "image/jpeg", 0.87);
    if (!blob) throw new Error(tr("This photo is too big for this browser"));
    return { file: blob, type: "image/jpeg", w: canvas.width, h: canvas.height };
  } finally {
    bmp.close?.();
  }
}

/** Size, length and a small cover of a video, or an error if this browser can't play it. */
function lookAtVideo(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const end = (fn, value) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      v.removeAttribute("src");
      v.load();
      fn(value);
    };
    const refuse = () => end(reject, new Error(tr("This browser can't play that video. Save it as an MP4 and try again")));
    const timer = setTimeout(refuse, 15_000);
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onerror = refuse;
    v.onloadedmetadata = () => {
      if (!v.videoWidth) return refuse();
      const about = { w: v.videoWidth, h: v.videoHeight, ms: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : undefined };
      // Some phones won't show a frame before you tap play: send it without a cover then.
      const slow = setTimeout(() => end(resolve, about), 5000);
      v.onseeked = () => {
        clearTimeout(slow);
        end(resolve, { ...about, cover: draw(v, v.videoWidth, v.videoHeight, COVER_MAX_SIDE).toDataURL("image/jpeg", 0.6) });
      };
      v.currentTime = Math.min(0.1, (v.duration || 1) / 2);
    };
    v.src = url;
  });
}

/**
 * Blanks the parts of an MP4 or MOV that hold where and with what it was filmed: the
 * `udta`, `meta` and `uuid` boxes and timed metadata tracks. They keep their size and become
 * "free" space, so nothing else in the file moves. Samples a metadata track pointed to stay
 * in the file as unlabeled bytes; phones keep the location in the boxes, not there.
 * WebM files are left alone, because browsers and phones don't put a location in them.
 */
export async function stripVideoDetails(file) {
  const head = async (at) => {
    const v = new DataView(await file.slice(at, at + 16).arrayBuffer());
    if (v.byteLength < 8) return null;
    let size = v.getUint32(0);
    let header = 8;
    if (size === 1 && v.byteLength === 16) {
      size = Number(v.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = file.size - at;
    return size < header ? null : { type: String.fromCharCode(...new Uint8Array(v.buffer, 4, 4)), size, header };
  };
  const first = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (first[0] === 0x1a && first[1] === 0x45 && first[2] === 0xdf && first[3] === 0xa3) return file;
  const unreadable = new Error(tr("That video's format isn't supported here. Use an MP4, MOV or WebM"));
  const parts = [];
  let moov = false;
  for (let at = 0; at < file.size; ) {
    const box = await head(at);
    if (!box || !/^[\w \xa9-]{4}$/.test(box.type) || (at === 0 && !["ftyp", "wide", "mdat", "moov", "free", "skip"].includes(box.type))) throw unreadable;
    const slice = file.slice(at, at + box.size);
    if (["moov", "meta", "uuid", "udta"].includes(box.type)) {
      if (box.size > 64 * 1024 * 1024) throw unreadable;
      const bytes = new Uint8Array(await slice.arrayBuffer());
      if (box.type === "moov") {
        moov = true;
        blankDetails(bytes, box.header);
      } else blank(bytes, 0, bytes.length, box.header);
      parts.push(bytes);
    } else parts.push(slice);
    at += box.size;
  }
  if (!moov) throw unreadable;
  return new Blob(parts, { type: file.type });
}

const FREE = [0x66, 0x72, 0x65, 0x65]; // "free"

function blank(bytes, at, size, header) {
  bytes.set(FREE, at + 4);
  bytes.fill(0, at + header, at + size);
}

/** Calls fn(type, at, size, header) for each box between `from` and `to`. */
function eachBox(bytes, from, to, fn) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = from; at + 8 <= to; ) {
    let size = v.getUint32(at);
    let header = 8;
    if (size === 1 && at + 16 <= to) {
      size = Number(v.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) return;
    fn(String.fromCharCode(...bytes.subarray(at + 4, at + 8)), at, size, header);
    at += size;
  }
}

function blankDetails(bytes, start) {
  const personal = (type) => type === "udta" || type === "meta" || type === "uuid";
  eachBox(bytes, start, bytes.length, (type, at, size, header) => {
    if (personal(type)) return blank(bytes, at, size, header);
    if (type !== "trak") return;
    let handler = "";
    eachBox(bytes, at + header, at + size, (t, a, n, h) => {
      if (personal(t)) blank(bytes, a, n, h);
      if (t === "mdia") {
        eachBox(bytes, a + h, a + n, (t2, a2, _n2, h2) => {
          if (t2 === "hdlr") handler = String.fromCharCode(...bytes.subarray(a2 + h2 + 8, a2 + h2 + 12));
        });
      }
    });
    if (handler === "meta") blank(bytes, at, size, header);
  });
}

async function prepareVideo(file) {
  const look = await lookAtVideo(file);
  const clean = await stripVideoDetails(file);
  const type = /webm/i.test(file.type) ? "video/webm" : /quicktime/i.test(file.type) || /\.mov$/i.test(file.name || "") ? "video/quicktime" : "video/mp4";
  return { file: clean, type, ...look };
}

/**
 * Prepares, encrypts and uploads a file for an encrypted chat. Resolves with
 * { file_id, url, media, file }: `media` goes inside the sealed message, `file` is the
 * readable version, so the sender doesn't download it again.
 * Voice messages pass their own { ms, peaks } in `voice`. A file that was prepared before, for another
 * chat, passes what is known about it in `ready`, with its `kind`.
 */
export async function uploadSealed(source, { signal, onUpdate, voice, ready, kind: known } = {}) {
  onUpdate?.({ phase: "preparing", progress: 0 });
  const kind = voice || known === "voice" ? "audio" : known || kindOf(source);
  const big = () => new Error(kind === "video" ? tr("Videos in encrypted chats can be up to 100 MB") : tr("Files in encrypted chats can be up to 100 MB"));
  if (kind !== "image" && source.size > MAX_SEALED_FILE) throw big();
  const { file, ...about } = ready ? { file: source, ...ready } : kind === "image" ? await preparePhoto(source) : kind === "video" ? await prepareVideo(source) : { file: source, type: source.type.split(";")[0], ...voice };
  if (file.size > MAX_SEALED_FILE) throw big();
  const { blob, key } = await encryptFile(file);
  if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
  const { id, url } = await upload(blob, { signal, onUpdate, sealed: true });
  const clear = new Blob([file], { type: about.type });
  remember(url, Promise.resolve(clear), clear.size);
  return { file_id: id, url, media: { ...about, key, size: file.size }, kind: kind === "audio" ? "voice" : kind };
}
