/**
 * End-to-end encryption for chats (one-to-one and groups) and call setup.
 *
 * Each browser makes its own key pair with libsodium (X25519). The private key stays in
 * this browser's IndexedDB; only the public key goes to the server. A message is encrypted
 * once with a random key (crypto_secretbox), and that key is sealed with crypto_box
 * (X25519 + XSalsa20-Poly1305) for every device of everyone in the chat. The sealed part
 * also holds a hash of the encrypted message, so someone in a group who knows the key still
 * can't pass off different words as the sender's.
 *
 * What this does not do (see docs/SECURITY.md): no forward secrecy (a stolen device key
 * opens every message that was sealed for it), a new browser can't read older messages,
 * and you rely on the server to hand out the right keys unless you compare safety numbers.
 */
import { api, ApiError } from "./api";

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

async function load(key) {
  try {
    return await store("readonly", (s) => s.get(key));
  } catch {
    return memory.get(key);
  }
}

async function save(key, value) {
  try {
    await store("readwrite", (s) => s.put(value, key));
    return true;
  } catch {
    memory.set(key, value);
    return false;
  }
}

async function forget(key) {
  memory.delete(key);
  try {
    await store("readwrite", (s) => s.delete(key));
  } catch {
    /* nothing stored */
  }
}

/* ---------- This device ---------- */

let deviceP = null;
let deviceUser = null;

function label() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
  const app = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${app} on ${os}`;
}

/** Two tabs opened at once must not each make a key: the second would replace the first. */
const oneAtATime = (name, fn) => (navigator.locks ? navigator.locks.request(name, fn) : fn());

async function makeDevice(userId) {
  const s = await sodium();
  const kp = s.crypto_box_keypair();
  const publicKey = s.to_base64(kp.publicKey, s.base64_variants.ORIGINAL);
  const { id } = await api("/e2ee/devices", { method: "POST", body: { public_key: publicKey, label: label() } });
  const device = { id, publicKey, privateKey: kp.privateKey };
  device.saved = await save(`device:${userId}`, device);
  return device;
}

/**
 * This browser's key for the signed-in user, made and registered the first time.
 * Resolves to null when encryption can't be set up (very old browser, server down).
 */
export function myDevice(user) {
  if (!user) return Promise.resolve(null);
  if (deviceP && deviceUser === user.id) return deviceP;
  deviceUser = user.id;
  deviceP = oneAtATime(`e2ee-device:${user.id}`, async () => {
    const stored = await load(`device:${user.id}`);
    if (stored?.id) {
      try {
        await api(`/e2ee/devices/${stored.id}/seen`, { method: "POST" });
        return stored;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 404) return stored;
        await forget(`device:${user.id}`);
      }
    }
    return makeDevice(user.id);
  }).catch(() => {
    deviceP = null;
    return null;
  });
  return deviceP;
}

/** Forgets this browser's key (after it was removed in Settings). */
export async function resetDevice(user) {
  await forget(`device:${user.id}`);
  deviceP = null;
  forgetAllKeys();
}

/* ---------- Everyone's keys in a chat ---------- */

const keyCache = new Map(); // conversation id -> { at, data }
const KEY_TTL = 5 * 60_000;
const keyRequests = new Map(); // conversation id -> { answer, joinFresh }

/**
 * Keys of everyone in a chat: { end_to_end, members: [{user_id, devices, past_devices}] }.
 * Also notes when the other person's keys change, for the "security code changed" notice.
 */
export async function chatKeys(convId, { fresh = false } = {}) {
  const hit = keyCache.get(convId);
  if (!fresh && hit && Date.now() - hit.at < KEY_TTL) return hit.data;
  // Opening a chat needs the keys once per message, all at the same moment: ask once for all of
  // them. A fresh list can only be shared with callers from this same moment, as one that was
  // asked for earlier may already be out of date.
  const waiting = keyRequests.get(convId);
  if (waiting && (!fresh || waiting.joinFresh)) return waiting.answer;
  const mine = { joinFresh: true };
  mine.answer = api(`/conversations/${convId}/keys`)
    .then((data) => {
      // Not if the keys changed (or were asked for again) while we waited.
      if (keyRequests.get(convId) === mine) keyCache.set(convId, { at: Date.now(), data });
      return data;
    })
    .finally(() => keyRequests.get(convId) === mine && keyRequests.delete(convId));
  keyRequests.set(convId, mine);
  setTimeout(() => (mine.joinFresh = false));
  return mine.answer;
}

export const forgetChatKeys = (convId) => {
  keyCache.delete(convId);
  keyRequests.delete(convId);
};
/** Someone added or removed a device: every cached key list may be stale. */
export const forgetAllKeys = () => {
  keyCache.clear();
  keyRequests.clear();
};

/** Whether a key really belongs to that person, according to the keys we were given. */
function knownKey(keys, userId, publicKey) {
  const m = keys.members.find((x) => x.user_id === userId);
  return !!m && [...m.devices, ...m.past_devices].some((d) => d.public_key === publicKey);
}

/* ---------- Sealing and opening ---------- */

const enc = (s, bytes) => s.to_base64(bytes, s.base64_variants.ORIGINAL);
const dec = (s, text) => s.from_base64(text, s.base64_variants.ORIGINAL);

/** Seals `payload` for every current device in the chat. Null when that isn't possible. */
export async function seal(user, convId, payload, { fresh = false } = {}) {
  const [s, device, keys] = await Promise.all([sodium(), myDevice(user), chatKeys(convId, { fresh })]);
  if (!device || !keys.end_to_end) return null;
  const mine = keys.members.find((m) => m.user_id === user.id);
  if (!mine?.devices.some((d) => d.id === device.id)) {
    // Our own key isn't listed yet (it was just made): ask again once.
    if (!fresh) return seal(user, convId, payload, { fresh: true });
    return null;
  }
  const plain = s.from_string(JSON.stringify(payload));
  const envelopes = keys.members.flatMap((m) =>
    m.devices.map((d) => {
      const nonce = s.randombytes_buf(s.crypto_box_NONCEBYTES);
      const box = s.crypto_box_easy(plain, nonce, dec(s, d.public_key), device.privateKey);
      return { device_id: d.id, nonce: enc(s, nonce), ciphertext: enc(s, box) };
    })
  );
  return { sender_device: device.id, envelopes };
}

/**
 * Opens a sealed payload sent by `senderId` from the device with `senderKey`.
 * Returns the payload object, or throws with .reason "missing" (not sealed for this
 * browser), "unknown_key" (the key isn't one of the sender's) or "broken". Without a
 * .reason it was a passing problem, such as no connection.
 */
export async function open(user, convId, { senderId, senderKey, envelopes }) {
  const [s, device] = await Promise.all([sodium(), myDevice(user)]);
  if (!device) throw new Error("no key on this device yet");
  const env = envelopes?.find((e) => e.device_id === device.id);
  if (!env) throw fail("missing");
  let keys = await chatKeys(convId);
  if (!knownKey(keys, senderId, senderKey)) {
    keys = await chatKeys(convId, { fresh: true });
    if (!knownKey(keys, senderId, senderKey)) throw fail("unknown_key");
  }
  try {
    const plain = s.crypto_box_open_easy(dec(s, env.ciphertext), dec(s, env.nonce), dec(s, senderKey), device.privateKey);
    return JSON.parse(s.to_string(plain));
  } catch {
    throw fail("broken");
  }
}

/* ---------- Messages ---------- */

const PAD = 160; // lengths are rounded up to this, so the server can't tell "yes" from "no"

/**
 * Encrypts one message: { kind, reply_to, body, url, media }. `media` describes an encrypted
 * file, key included. Resolves to what the API stores, or null when it can't be sealed.
 */
export async function sealMessage(user, convId, { kind, reply_to, body = "", url, media }, opts) {
  const s = await sodium();
  const inner = JSON.stringify({ c: convId, kind, r: reply_to || null, body, url, media });
  const key = s.randombytes_buf(s.crypto_secretbox_KEYBYTES);
  const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
  const box = s.crypto_secretbox_easy(s.pad(s.from_string(inner), PAD), nonce, key);
  const sealedKey = await seal(user, convId, { v: 2, k: enc(s, key), h: enc(s, s.crypto_generichash(32, box)) }, opts);
  return sealedKey && { ...sealedKey, sealed: { nonce: enc(s, nonce), ciphertext: enc(s, box) } };
}

const fail = (reason) => Object.assign(new Error(reason), { reason });

/** Opens one sealed message and checks it is what the server says it is. */
async function openMessage(user, m) {
  const env = await open(user, m.conversation_id, { senderId: m.sender?.id, senderKey: m.sender_key, envelopes: m.envelopes });
  if (env.v !== 2) {
    // From before group encryption: the text itself was sealed for each device.
    if (env.c !== m.conversation_id) throw fail("unknown_key");
    return { body: String(env.body ?? "") };
  }
  const s = await sodium();
  let p;
  try {
    const box = dec(s, m.sealed.ciphertext);
    if (enc(s, s.crypto_generichash(32, box)) !== env.h) throw fail("broken");
    p = JSON.parse(s.to_string(s.unpad(s.crypto_secretbox_open_easy(box, dec(s, m.sealed.nonce), dec(s, env.k)), PAD)));
  } catch {
    throw fail("broken");
  }
  if (p.c !== m.conversation_id || p.kind !== m.kind) throw fail("unknown_key");
  return { body: String(p.body ?? ""), url: safeUrl(p.kind, p.url), media: p.media, replyTo: p.r };
}

/**
 * The address of a GIF or sticker someone sent. The server can't check these for us, so only
 * our own files and GIPHY's are loaded; anything else could be used to track who opens it.
 */
export function safeUrl(kind, url) {
  if (typeof url !== "string" || url.includes("..") || url.length > 500) return undefined;
  if (/^\/media\/[\w./-]+$/.test(url)) return url;
  return kind === "gif" && /^https:\/\/(i|media\d*)\.giphy\.com\//.test(url) ? url : undefined;
}

const opened = new Map(); // message id -> what was inside, or { failed }

const FAILED_TEXT = {
  missing: "This message was sent before this browser had a key for the chat, so it can't be read here.",
  unknown_key: "This message couldn't be verified, so it isn't shown.",
  broken: "This message couldn't be decrypted.",
  offline: "Couldn't check this message. Reload to try again.",
};

/** Fills in the content of sealed messages (in place) and marks how each one went. */
export async function openMessages(user, list) {
  await Promise.all(
    list.map(async (m) => {
      if (!m || !m.encrypted || m.deleted || m.e2ee) return;
      let r = opened.get(m.id);
      if (!r) {
        try {
          r = await openMessage(user, m);
        } catch (e) {
          r = { failed: e.reason || "offline" };
        }
        // Trouble reaching the server passes; don't remember it as a broken message.
        if (r.failed !== "offline") opened.set(m.id, r);
      }
      m.body = r.body ?? "";
      if (r.url) m.attachment_url = r.url;
      m.media = r.media;
      if (r.media?.ms) m.duration_ms = r.media.ms;
      // The server can't change which message a reply answers.
      if (m.reply_to && r.replyTo !== undefined && r.replyTo !== m.reply_to.id) m.reply_to = null;
      m.e2ee = r.failed ? "failed" : "ok";
      m.e2eeNote = r.failed ? FAILED_TEXT[r.failed] : "";
      m.envelopes = undefined;
      m.sealed = undefined;
    })
  );
  return list;
}

/** Remembers what we sent, so our own message shows at once. */
export function rememberSent(id, { body = "", url, media }) {
  opened.set(id, { body, url, media });
}

/* ---------- Never quietly turning encryption off ---------- */

const onKey = (meId, convId) => `e2ee-on:${meId}:${convId}`;
/** Notes that this chat is encrypted, so a later "it isn't" from the server is questioned. */
export const noteEncrypted = (meId, convId) => localStorage.setItem(onKey(meId, convId), "1");
export const wasEncrypted = (meId, convId) => localStorage.getItem(onKey(meId, convId)) === "1";
export const allowPlain = (meId, convId) => localStorage.removeItem(onKey(meId, convId));

/** People in the chat who have no key, so they can't read new encrypted messages. */
export const withoutKeys = (keys) => (keys?.members || []).filter((m) => !m.former && !m.devices.length).map((m) => m.user_id);

/* ---------- Safety numbers ---------- */

/**
 * A 60-digit number both people see the same way. It changes whenever either person adds
 * or removes a device. If it matches on both phones, nobody swapped a key in between.
 */
export async function safetyNumber(keys) {
  const s = await sodium();
  const parts = keys.members
    .map((m) => `${m.user_id}:${m.devices.map((d) => d.public_key).sort().join(",")}`)
    .sort();
  const digest = s.crypto_generichash(60, s.from_string(parts.join("|")));
  const groups = [];
  for (let i = 0; i < 60; i += 5) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = n * 256 + digest[i + j];
    groups.push(String(n % 100000).padStart(5, "0"));
  }
  return groups;
}

/** Remembers everyone's keys we've seen. Returns the ids of people who have a new one. */
export function changedKeys(meId, keys) {
  return keys.members
    .filter((m) => m.user_id !== meId && !m.former)
    .filter((m) => {
      const k = `e2ee-seen:${meId}:${m.user_id}`;
      const now = m.devices.map((d) => d.public_key).sort();
      const before = JSON.parse(localStorage.getItem(k) || "null");
      localStorage.setItem(k, JSON.stringify([...new Set([...(before || []), ...now])]));
      return !!before && now.some((x) => !before.includes(x));
    })
    .map((m) => m.user_id);
}

/** "Verified" is a local mark: the safety number you compared in person. */
export const verifiedNumber = (meId, otherId) => localStorage.getItem(`e2ee-verified:${meId}:${otherId}`);
export const setVerified = (meId, otherId, number) =>
  number ? localStorage.setItem(`e2ee-verified:${meId}:${otherId}`, number) : localStorage.removeItem(`e2ee-verified:${meId}:${otherId}`);
