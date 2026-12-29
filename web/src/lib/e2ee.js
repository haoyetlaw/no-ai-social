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
 * opens every message that was sealed for it), and you rely on the server to hand out the
 * right keys unless you compare safety numbers. A new browser can only read older messages
 * after it's given the recovery code of a backup (keyBackup.js).
 */
import { api, ApiError } from "./api";
import { onForget } from "./cache";
import { change, dec, enc, forget, load, oneAtATime, onOtherTab, sodium, tellTabs } from "./keyStore";
import { tr } from "./tr";

export { sodium };

/* ---------- This device ---------- */

let deviceP = null;
let deviceUser = null;
/** Goes up when someone logs in or out. What was started before must not go on as nobody, or as the next person. */
let visit = 0;
onForget(() => {
  visit++;
  deviceP = null;
  deviceUser = null;
});
const stillHere = (since) => {
  if (since !== visit) throw new Error("Logged out");
};

function label() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
  const app = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${app} on ${os}`;
}

async function makeDevice(userId, since) {
  const s = await sodium();
  stillHere(since);
  const kp = s.crypto_box_keypair();
  const publicKey = s.to_base64(kp.publicKey, s.base64_variants.ORIGINAL);
  const { id } = await api("/e2ee/devices", { method: "POST", body: { public_key: publicKey, label: label() } });
  const device = { id, publicKey, privateKey: kp.privateKey };
  // One that's there after all wins: another tab made it, or the browser couldn't read it just now.
  const { value, saved } = await change(`device:${userId}`, (old) => (old?.id ? old : device));
  if (value.id === id) {
    device.saved = saved;
    tellTabs();
  } else api(`/e2ee/devices/${id}`, { method: "DELETE" }).catch(() => {});
  return value;
}

/**
 * This browser's key for the signed-in user, made and registered the first time.
 * Resolves to null when encryption can't be set up (very old browser, server down).
 */
export function myDevice(user) {
  if (!user) return Promise.resolve(null);
  if (deviceP && deviceUser === user.id) return deviceP;
  deviceUser = user.id;
  const since = visit;
  const mine = oneAtATime(`e2ee-device:${user.id}`, async () => {
    const stored = await load(`device:${user.id}`);
    stillHere(since);
    if (stored?.id) {
      try {
        await api(`/e2ee/devices/${stored.id}/seen`, { method: "POST" });
        return stored;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 404) return stored;
        // Removed from another device. It still opens the messages this browser already had.
        await holdKeys(user, [stored]);
        await forget(`device:${user.id}`);
      }
    }
    return makeDevice(user.id, since);
  }).catch(() => {
    if (deviceP === mine) deviceP = null;
    return null;
  });
  deviceP = mine;
  return mine;
}

/**
 * Looks again whether this browser's key still counts, and makes a new one if it was removed (in
 * Settings on another device, say). Resolves like myDevice.
 */
export function checkDevice(user) {
  deviceP = null;
  return myDevice(user);
}

/* ---------- Keys of earlier devices ---------- */

let heldP = null;
let heldUser = null;

/**
 * Keys of this person's other or earlier devices: [{ id, publicKey, privateKey }]. They only
 * open old messages. New ones are never sent from them.
 */
export function heldKeys(user) {
  if (heldP && heldUser === user.id) return heldP;
  heldUser = user.id;
  heldP = load(`held:${user.id}`).then((l) => l || []);
  return heldP;
}

/** Keeps more keys that open old messages. */
export const holdKeys = (user, keys) =>
  oneAtATime(`e2ee-held:${user.id}`, async () => {
    await change(`held:${user.id}`, (old) => {
      const all = new Map((old || []).map((k) => [k.id, k]));
      for (const { id, publicKey, privateKey } of keys) all.set(id, { id, publicKey, privateKey });
      return [...all.values()];
    });
    heldP = null;
    forgetOpened();
    tellTabs();
  });

onOtherTab(() => {
  deviceP = null;
  heldP = null;
  forgetOpened();
});

/** Forgets every key this browser has (after it was removed in Settings). */
export async function resetDevice(user) {
  await Promise.all([forget(`device:${user.id}`), forget(`held:${user.id}`), forget(`backup:${user.id}`)]);
  deviceP = null;
  heldP = null;
  keyCache.clear();
  forgetOpened();
  tellTabs();
}

/* ---------- Everyone's keys in a chat ---------- */

const keyCache = new Map(); // conversation id -> { at, data }
const asking = new Map(); // conversation id -> the request in flight
const KEY_TTL = 5 * 60_000;

/**
 * Keys of everyone in a chat: { end_to_end, members: [{user_id, devices, past_devices}] }.
 * Also notes when the other person's keys change, for the "security code changed" notice.
 */
export async function chatKeys(convId, { fresh = false, maxAge = fresh ? 0 : KEY_TTL } = {}) {
  const hit = keyCache.get(convId);
  if (hit && Date.now() - hit.at < maxAge) return hit.data;
  // A page of messages asks for the same keys many times at once: one request answers them all.
  if (!fresh && asking.has(convId)) return asking.get(convId);
  const job = api(`/conversations/${convId}/keys`).then((data) => {
    if (asking.get(convId) === job) keyCache.set(convId, { at: Date.now(), data });
    return data;
  });
  asking.set(convId, job);
  try {
    return await job;
  } finally {
    if (asking.get(convId) === job) asking.delete(convId);
  }
}

export const forgetChatKeys = (convId) => {
  keyCache.delete(convId);
  asking.delete(convId);
};
/** Someone added or removed a device: every cached key list may be stale. */
export const forgetAllKeys = () => {
  keyCache.clear();
  asking.clear();
  looks.clear();
};

/** Whether a key really belongs to that person, according to the keys we were given. */
function knownKey(keys, userId, publicKey) {
  const m = keys.members.find((x) => x.user_id === userId);
  return !!m && [...m.devices, ...m.past_devices].some((d) => d.public_key === publicKey);
}

const looks = new Map(); // chat and key -> { at, job }, the last time we asked because of a key we didn't know

/**
 * Everyone's keys, asked for again when `publicKey` isn't among them: its owner may have got it
 * a moment ago. Not again for every message of a sender whose key really isn't there.
 */
async function keysWith(convId, userId, publicKey) {
  const keys = await chatKeys(convId);
  if (knownKey(keys, userId, publicKey)) return keys;
  const id = `${convId} ${publicKey}`;
  let look = looks.get(id);
  if (!look || Date.now() - look.at > 5000) {
    look = { at: Date.now(), job: chatKeys(convId, { fresh: true }) };
    looks.set(id, look);
    look.job.catch(() => looks.get(id) === look && looks.delete(id));
  }
  return look.job;
}

/* ---------- Sealing and opening ---------- */

/**
 * Seals `payload` for every current device in the chat, or only for those of the person `to`.
 * Null when that isn't possible.
 */
export async function seal(user, convId, payload, { fresh = false, to = null, checked = false } = {}) {
  const [s, device, keys] = await Promise.all([sodium(), myDevice(user), chatKeys(convId, { fresh })]);
  if (!device || !keys.end_to_end) return null;
  const mine = keys.members.find((m) => m.user_id === user.id);
  if (!mine?.devices.some((d) => d.id === device.id)) {
    // Our own key isn't listed yet (it was just made): ask again once.
    if (!fresh) return seal(user, convId, payload, { fresh: true, to });
    // Or it was removed since this page opened.
    if (checked) return null;
    await checkDevice(user);
    return seal(user, convId, payload, { fresh: true, to, checked: true });
  }
  const plain = s.from_string(JSON.stringify(payload));
  const readers = to ? keys.members.filter((m) => m.user_id === to) : keys.members;
  if (!readers.some((m) => m.devices.length)) return null;
  const envelopes = readers.flatMap((m) =>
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
  let env = envelopes?.find((e) => e.device_id === device.id);
  let key = device;
  if (!env && envelopes?.length) {
    key = (await heldKeys(user)).find((k) => envelopes.some((e) => e.device_id === k.id));
    env = key && envelopes.find((e) => e.device_id === key.id);
  }
  if (!env) throw fail("missing");
  if (!knownKey(await keysWith(convId, senderId, senderKey), senderId, senderKey)) throw fail("unknown_key");
  try {
    const plain = s.crypto_box_open_easy(dec(s, env.ciphertext), dec(s, env.nonce), dec(s, senderKey), key.privateKey);
    return JSON.parse(s.to_string(plain));
  } catch {
    throw fail("broken");
  }
}

/* ---------- Things too big to repeat for every device ---------- */

/** Encrypts `payload` once, and seals its key for each device. Null when that isn't possible. */
export async function sealLarge(user, convId, payload, opts) {
  const s = await sodium();
  const key = s.randombytes_buf(s.crypto_secretbox_KEYBYTES);
  const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
  const box = s.crypto_secretbox_easy(s.from_string(JSON.stringify(payload)), nonce, key);
  const sealedKey = await seal(user, convId, { v: 2, k: enc(s, key), h: enc(s, s.crypto_generichash(32, box)) }, opts);
  return sealedKey && { ...sealedKey, sealed: { nonce: enc(s, nonce), ciphertext: enc(s, box) } };
}

/** Opens what sealLarge made. Throws like `open`. */
export async function openLarge(user, convId, { sealed, ...rest }) {
  const env = await open(user, convId, rest);
  const s = await sodium();
  try {
    const box = dec(s, sealed.ciphertext);
    if (enc(s, s.crypto_generichash(32, box)) !== env.h) throw fail("broken");
    return JSON.parse(s.to_string(s.crypto_secretbox_open_easy(box, dec(s, sealed.nonce), dec(s, env.k))));
  } catch {
    throw fail("broken");
  }
}

/* ---------- Messages ---------- */

const PAD = 160; // lengths are rounded up to this, so the server can't tell "yes" from "no"

/**
 * Encrypts one message: { kind, reply_to, body, url, media, post, story }. `media` describes an
 * encrypted file, key included. `post` and `story` are ids: what was shared or answered. `forwarded` is
 * true for one from another chat, and `edits` is the id of the message this replaces. Resolves to what the API stores, or null when it can't be sealed.
 */
export async function sealMessage(user, convId, { kind, reply_to, body = "", url, media, post, story, forwarded, edits }, opts) {
  const s = await sodium();
  const inner = JSON.stringify({ c: convId, kind, r: reply_to || null, body, url, media, post, story, fwd: forwarded || undefined, e: edits });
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
  // Changed by its sender, and they changed this one: the server can't put other words of theirs here.
  if ((p.e || null) !== (m.edited_at ? m.id : null)) throw fail("unknown_key");
  // The key stays with the message: whoever reports it can prove what it said.
  return { body: String(p.body ?? ""), url: safeUrl(p.kind, p.url), media: p.media, post: idOnly(p.post), story: idOnly(p.story), forwarded: p.fwd === true, replyTo: p.r, key: env.k };
}

/** The id of a post or story someone put in a message, or undefined if it's anything else. */
const idOnly = (id) => (/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(id) ? id : undefined);

/**
 * The address of a GIF or sticker someone sent. The server can't check these for us, so only
 * our own files and GIPHY's are loaded; anything else could be used to track who opens it.
 */
export function safeUrl(kind, url) {
  if (typeof url !== "string" || url.includes("..") || url.length > 500) return undefined;
  if (/^\/media\/[\w./-]+$/.test(url)) return url;
  return kind === "gif" && /^https:\/\/(i|media\d*)\.giphy\.com\//.test(url) ? url : undefined;
}

const opened = new Map(); // message id -> what was inside (and which version), or { failed }; reactions have longer ids
const version = (m) => m.edited_at || null;

/** Opens everything again next time: other keys arrived, or someone else signed in. */
export const forgetOpened = () => opened.clear();
onForget(forgetOpened);

const FAILED_TEXT = {
  missing: tr("This message was sent before this browser had a key for the chat, so it can't be read here."),
  unknown_key: tr("This message couldn't be verified, so it isn't shown."),
  broken: tr("This message couldn't be decrypted."),
  offline: tr("Couldn't check this message. Reload to try again."),
};

/**
 * Fills in the content of sealed messages (in place) and marks how each one went.
 * `keep: false` doesn't remember them, for going through a lot of messages once.
 */
export async function openMessages(user, list, { keep = true } = {}) {
  await Promise.all(
    list.map(async (m) => {
      if (!m || !m.encrypted || m.deleted || m.e2ee) return;
      let r = opened.get(m.id);
      if (!r || r.version !== version(m)) {
        try {
          r = await openMessage(user, m);
        } catch (e) {
          r = { failed: e.reason || "offline" };
        }
        // Trouble reaching the server passes; don't remember it as a broken message.
        if (keep && r.failed !== "offline") opened.set(m.id, { ...r, kind: m.kind, version: version(m) });
      }
      m.body = r.body ?? "";
      if (r.url) m.attachment_url = r.url;
      m.media = r.media;
      m.sharedPost = r.post;
      m.sharedStory = r.story;
      m.forwarded = !!r.forwarded;
      m.messageKey = r.key;
      if (r.media?.ms) m.duration_ms = r.media.ms;
      // The server can't change which message a reply answers.
      if (m.reply_to && r.replyTo !== undefined && r.replyTo !== m.reply_to.id) m.reply_to = null;
      m.e2ee = r.failed ? "failed" : "ok";
      m.e2eeNote = r.failed ? FAILED_TEXT[r.failed] : "";
      m.e2eeMissing = r.failed === "missing";
      m.envelopes = undefined;
      m.sealed = undefined;
    })
  );
  return list;
}

/** Remembers what we sent, so our own message shows at once. */
export function rememberSent(m, { body = "", url, media, post, story, forwarded }) {
  opened.set(m.id, { body, url, media, post, story, forwarded, kind: m.kind, version: version(m) });
}

/** What a message opened earlier said, if it did and hasn't been changed since (`edited`: when it last was). */
export function openedEarlier(id, edited) {
  const r = opened.get(id);
  return r && !r.failed && r.version === (edited || null) ? r : null;
}

/* ---------- Reactions ---------- */

const EMOJI_BYTES = 64; // as long as the longest emoji the server takes

/** Seals a reaction to a message. Every emoji comes out the same length. Null when it can't be sealed. */
export function sealReaction(user, convId, messageId, emoji) {
  const p = " ".repeat(Math.max(0, EMOJI_BYTES - new TextEncoder().encode(emoji).length));
  return seal(user, convId, { v: "reaction", c: convId, m: messageId, e: emoji, p });
}

/** One emoji and no words: the server can't check that for us. The same rule as is_emoji in the API. */
function isEmoji(e) {
  const chars = typeof e === "string" ? [...e] : [];
  return chars.length > 0 && chars.length <= 16 && !/[\p{L}\s]/u.test(e) && chars.every((c) => c > "\x7f" || /[#*\d]/.test(c)) && chars.some((c) => c.codePointAt(0) >= 0x2100 || c === "©" || c === "®");
}

/**
 * The reactions on a message with the sealed ones opened. Those this browser can't open are left
 * out, such as from before someone joined the group.
 */
export async function openReactions(user, convId, messageId, list) {
  const all = await Promise.all(
    (list || []).map(async (r) => {
      if (!r.encrypted) return r;
      const id = `${messageId} ${r.user_id} ${r.envelopes[0]?.ciphertext}`;
      let emoji = opened.get(id);
      if (!emoji) {
        try {
          const p = await open(user, convId, { senderId: r.user_id, senderKey: r.sender_key, envelopes: r.envelopes });
          if (p.v !== "reaction" || p.c !== convId || p.m !== messageId || !isEmoji(p.e)) return null;
          emoji = p.e;
        } catch {
          return null;
        }
        opened.set(id, emoji);
      }
      return { user_id: r.user_id, username: r.username, emoji };
    })
  );
  return all.filter(Boolean);
}

/* ---------- Never quietly turning encryption off ---------- */

const onKey = (meId, convId) => `e2ee-on:${meId}:${convId}`;
/** Notes that this chat is encrypted, so a later "it isn't" from the server is questioned. */
export const noteEncrypted = (meId, convId) => localStorage.setItem(onKey(meId, convId), "1");
/** `keys` also say whether it was, for a browser that hasn't written in this chat yet. */
export function wasEncrypted(meId, convId, keys) {
  const noted = localStorage.getItem(onKey(meId, convId));
  return noted ? noted === "1" : !!keys.was_encrypted;
}
/** They said yes to sending without encryption. Holds until the chat is encrypted again. */
export const allowPlain = (meId, convId) => localStorage.setItem(onKey(meId, convId), "0");
export const plainAllowed = (meId, convId) => localStorage.getItem(onKey(meId, convId)) === "0";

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
