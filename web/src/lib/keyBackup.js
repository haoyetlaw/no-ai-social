/**
 * Encrypted backup of your chat keys, so a new phone or browser can read older messages.
 *
 * Turning it on makes a recovery code in this browser: 130 random bits, far too many to guess,
 * so no slow password hashing is needed. The code never goes to the server. Two keys are made
 * from it:
 *  - an X25519 key pair. Each device seals its own private key for the public half
 *    (crypto_box_seal), so a device can add to the backup without being able to open it.
 *  - a MAC key (keyed BLAKE2b) that proves an entry came from a device that had the code.
 *    Without it, the server could slip in a key it knows and forge messages to you with it.
 *
 * A device only joins a backup when it is given the code, or by another of your devices that you
 * approved it from (deviceLink.js). Trusting whatever public key the
 * server names would let the server collect everyone's private keys.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { heldKeys, holdKeys, myDevice } from "./e2ee";
import { dec, enc, forget, load, onOtherTab, save, sodium, tellTabs } from "./keyStore";
import { live } from "./live";
import { tr } from "./tr";

/* ---------- The recovery code ---------- */

const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // no I, L, O or U, which are easy to misread
const SECRET = 26; // letters of 5 bits each
const CHECK = 2; // letters at the end that catch typos

const letters = (bytes) => [...bytes].map((b) => LETTERS[b & 31]).join("");
const checkOf = (s, secret) => letters(s.crypto_generichash(CHECK + 14, s.from_string(`human recovery code ${secret}`)).subarray(0, CHECK));

/** A new code, in groups of four: "7K2M-…". */
export async function newCode() {
  const s = await sodium();
  const secret = letters(s.randombytes_buf(SECRET));
  return (secret + checkOf(s, secret)).match(/.{4}/g).join("-");
}

/** The secret part of a typed or pasted code. Throws with a message people can act on. */
async function readCode(text) {
  const s = await sodium();
  const code = text.toUpperCase().replace(/[\s\-–—_.]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const length = SECRET + CHECK;
  if (code.length !== length) throw new Error(tr("A recovery code has {length} letters and numbers. This one has {n}", { length, n: code.length }));
  const secret = code.slice(0, SECRET);
  if ([...code].some((c) => !LETTERS.includes(c)) || checkOf(s, secret) !== code.slice(SECRET)) throw new Error(tr("There's a typo in that code. Check it and try again"));
  return secret;
}

async function keysFrom(secret) {
  const s = await sodium();
  const root = s.crypto_generichash(32, s.from_string(secret), s.from_string("human key backup v1"));
  const part = (name) => s.crypto_generichash(32, s.from_string(name), root);
  const box = s.crypto_box_seed_keypair(part("box"));
  return { publicKey: enc(s, box.publicKey), privateKey: box.privateKey, macKey: part("mac") };
}

/* ---------- Entries: one device's private key each ---------- */

const macOf = (s, userId, deviceId, sealed, macKey) => s.crypto_generichash(32, s.from_string(`${userId}|${deviceId}|${sealed}`), macKey);

function sealKey(s, user, { publicKey, macKey }, d) {
  const inside = JSON.stringify({ v: 1, u: user.id, d: d.id, k: enc(s, d.privateKey) });
  const sealed = enc(s, s.crypto_box_seal(s.from_string(inside), dec(s, publicKey)));
  return { device_id: d.id, sealed, mac: enc(s, macOf(s, user.id, d.id, sealed, macKey)) };
}

/** Opens one entry, or null when it isn't genuine. */
function openKey(s, user, keys, entry) {
  try {
    if (!s.memcmp(dec(s, entry.mac), macOf(s, user.id, entry.device_id, entry.sealed, keys.macKey))) return null;
    const p = JSON.parse(s.to_string(s.crypto_box_seal_open(dec(s, entry.sealed), dec(s, keys.publicKey), keys.privateKey)));
    if (p.u !== user.id || p.d !== entry.device_id) return null;
    const privateKey = dec(s, p.k);
    return { id: p.d, privateKey, publicKey: enc(s, s.crypto_scalarmult_base(privateKey)) };
  } catch {
    return null;
  }
}

/* ---------- Turning it on, restoring, keeping it current ---------- */

const CHANGED = "e2ee-backup"; // window event: { detail: { restored } }
const show = (detail) => window.dispatchEvent(new CustomEvent(CHANGED, { detail }));
function changed({ restored = false } = {}) {
  show({ restored });
  tellTabs(restored);
}
onOtherTab(({ restored }) => restored && show({ restored }));

/** Calls fn when this browser got keys for older messages. Returns a function that stops it. */
export function onRestored(fn) {
  const on = (e) => e.detail.restored && fn();
  window.addEventListener(CHANGED, on);
  return () => window.removeEventListener(CHANGED, on);
}

async function everyKey(user) {
  const device = await myDevice(user);
  if (!device) throw new Error(tr("Encryption isn't ready on this device. Reload and try again"));
  const held = await heldKeys(user);
  return [device, ...held.filter((k) => k.id !== device.id)];
}

const fetchBackup = async () => (await api("/e2ee/backup")).backup;
/** What this browser remembers of the backup: enough to add keys to it, not to open it. */
const join = (user, id, { publicKey, macKey }) => save(`backup:${user.id}`, { id, publicKey, macKey });

/**
 * Starts a backup that `code` opens, holding every key this browser has.
 * `replaces` is the id of the backup it takes the place of, if there is one.
 */
export async function startBackup(user, code, replaces = null) {
  const [s, keys, mine] = await Promise.all([sodium(), readCode(code).then(keysFrom), everyKey(user)]);
  const { id } = await api("/e2ee/backup", { method: "POST", body: { public_key: keys.publicKey, replaces, keys: mine.map((d) => sealKey(s, user, keys, d)) } });
  await join(user, id, keys);
  changed();
}

/** Gets the keys in the backup into this browser and adds its own. Resolves to how many were new. */
export async function restoreBackup(user, code) {
  const [s, keys] = await Promise.all([sodium(), readCode(code).then(keysFrom)]);
  const backup = await fetchBackup();
  if (!backup) throw new Error(tr("There's no backup to restore. It may have been turned off"));
  if (backup.public_key !== keys.publicKey) throw new Error(tr("That code doesn't open your backup. If you made a new code since, use the newest one"));
  const had = new Set((await everyKey(user)).map((k) => k.id));
  const found = backup.keys.map((e) => openKey(s, user, keys, e)).filter((k) => k && !had.has(k.id));
  if (found.length) await holdKeys(user, found);
  await join(user, backup.id, keys);
  await addMissing(s, user, keys, backup).catch(() => {}); // tried again the next time the app opens
  changed({ restored: found.length > 0 });
  return found.length;
}

/* ---------- Handing keys to another device yourself (deviceLink.js) ---------- */

/** Every key this browser has, and its place in the backup, ready to be sealed. */
export async function exportKeys(user) {
  const [s, mine, joined] = await Promise.all([sodium(), everyKey(user), load(`backup:${user.id}`)]);
  return {
    user: user.id,
    devices: mine.map((k) => ({ id: k.id, key: enc(s, k.privateKey) })),
    backup: joined ? { id: joined.id, publicKey: joined.publicKey, macKey: enc(s, joined.macKey) } : null,
  };
}

/** Takes in what exportKeys gave. Only for keys known to come from one's own device. */
export async function importKeys(user, { user: owner, devices, backup }) {
  if (owner !== user.id) throw new Error(tr("Those keys belong to another account"));
  const s = await sodium();
  const had = new Set((await everyKey(user)).map((k) => k.id));
  const found = devices.filter((d) => !had.has(d.id)).map((d) => {
    const privateKey = dec(s, d.key);
    return { id: d.id, privateKey, publicKey: enc(s, s.crypto_scalarmult_base(privateKey)) };
  });
  if (found.length) await holdKeys(user, found);
  if (backup) await join(user, backup.id, { publicKey: backup.publicKey, macKey: dec(s, backup.macKey) });
  changed({ restored: found.length > 0 });
  return found.length;
}

/** Whether there are older devices of yours and this browser has none of their keys. */
async function isNew(user) {
  const mine = await myDevice(user); // first, so that it's in the list
  const [{ items }, held] = await Promise.all([api("/e2ee/devices"), heldKeys(user)]);
  const me = items.find((d) => d.id === mine?.id);
  return !!me && !held.length && items.some((d) => d.active && d.created_at < me.created_at);
}

async function addMissing(s, user, joined, backup) {
  const there = new Set(backup.keys.map((k) => k.device_id));
  const missing = (await everyKey(user)).filter((k) => !there.has(k.id));
  if (missing.length) await api(`/e2ee/backup/${backup.id}/keys`, { method: "POST", body: { keys: missing.map((d) => sealKey(s, user, joined, d)) } });
}

export async function stopBackup(user, id) {
  await api(`/e2ee/backup/${id}`, { method: "DELETE" });
  await forget(`backup:${user.id}`);
  changed();
}

/**
 * Where this browser stands: { state, backup }.
 *  - "off": there is no backup
 *  - "locked": there is one, and this browser hasn't been given its code
 *  - "on": this browser's keys are in it (adds them if they weren't yet)
 * `fresh` says that this browser could get older messages from another device of yours.
 */
async function checkBackup(user) {
  const [backup, joined] = await Promise.all([fetchBackup(), load(`backup:${user.id}`)]);
  if (!backup) return { state: "off", backup: null, fresh: await isNew(user).catch(() => false) };
  if (joined?.id !== backup.id || joined.publicKey !== backup.public_key) return { state: "locked", backup, fresh: true };
  await addMissing(await sodium(), user, joined, backup);
  return { state: "on", backup };
}

/** The backup's state for showing on screen. `state` is null until it's known. */
export function useKeyBackup(user) {
  const [status, setStatus] = useState({ state: null, backup: null });
  const asked = useRef(0);
  const refresh = useCallback(() => {
    const turn = ++asked.current; // only the latest answer counts
    return checkBackup(user).then((s) => turn === asked.current && setStatus(s)).catch(() => {});
  }, [user]);
  useEffect(() => {
    refresh();
    const off = live.on((ev) => (ev.type === "key_backup" || ev.type === "reconnected") && refresh());
    window.addEventListener(CHANGED, refresh);
    return () => {
      off();
      window.removeEventListener(CHANGED, refresh);
    };
  }, [refresh]);
  return { ...status, refresh };
}
