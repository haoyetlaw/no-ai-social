/**
 * Hands your chat keys from a device that has them to a new one, by scanning a code.
 *
 * The code goes from screen to camera and never to the server. It holds a random secret that
 * signs what the two devices send each other through the server:
 *  - The new device shows the code: it also holds a public key made for this. The old device
 *    seals its keys for it.
 *  - The old device shows the code: the new one answers with such a public key, signed.
 * So the server can't read the keys, and can't swap in its own at either end. Someone who
 * photographs the code still needs to be signed in to the account, and the old device asks
 * before it sends anything.
 */
import { api } from "./api";
import { myDevice } from "./e2ee";
import { exportKeys, importKeys } from "./keyBackup";
import { dec, enc, sodium } from "./keyStore";
import { live } from "./live";
import { tr } from "./tr";

const SECRET = 32;
const macOf = (s, secret, what, user, id, text) => enc(s, s.crypto_generichash(32, s.from_string(["human device link v1", what, user.id, id, text].join("|")), secret));
const genuine = (s, a, b) => typeof a === "string" && a.length === b.length && s.memcmp(s.from_string(a), s.from_string(b));

/** An address, so that a phone's own camera app can open it too. What's after # isn't sent. */
const toText = (s, side, id, bytes) => `${location.origin}/link-device#${side}.${id}.${s.to_base64(bytes, s.base64_variants.URLSAFE_NO_PADDING)}`;

/** What a scanned code says, or null when it isn't one of ours. `side` is the device that showed it. */
export async function readCode(text) {
  const m = /#(new|old)\.([0-9a-f-]{36})\.([\w-]{40,100})$/.exec(text || "");
  if (!m) return null;
  const s = await sodium();
  try {
    const bytes = s.from_base64(m[3], s.base64_variants.URLSAFE_NO_PADDING);
    if (bytes.length !== (m[1] === "new" ? 2 : 1) * SECRET) return null;
    return { side: m[1], id: m[2], secret: bytes.slice(0, SECRET), publicKey: m[1] === "new" ? enc(s, bytes.slice(SECRET)) : null };
  } catch {
    return null;
  }
}

/** Waits until the link has what `ready` looks for. Rejects when the code expired or was called off. */
function waitFor(id, ready, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    let off = () => {};
    const stop = (fn, v) => {
      clearInterval(timer);
      off();
      signal.removeEventListener("abort", gone);
      fn(v);
    };
    const gone = () => stop(reject, new DOMException("closed", "AbortError"));
    const look = () =>
      api(`/e2ee/links/${id}`).then(
        (l) => ready(l) && stop(resolve, l),
        (e) => e.status === 404 && stop(reject, new Error(tr("That code has expired. Make a new one")))
      );
    if (signal.aborted) return gone();
    signal.addEventListener("abort", gone);
    // The live event makes it quick; asking now and then covers a dropped connection.
    off = live.on((ev) => ev.type === "device_link" && ev.id === id && look());
    timer = setInterval(look, 4000);
    look();
  });
}

const start = async (body) => (await api("/e2ee/links", { method: "POST", body })).id;
export const cancel = (id) => api(`/e2ee/links/${id}`, { method: "DELETE" }).catch(() => {});

/* ---------- On the new device ---------- */

async function needDevice(user) {
  const device = await myDevice(user);
  if (!device) throw new Error(tr("Encryption isn't ready on this device. Reload and try again"));
  return device;
}

async function receive(user, id, secret, pair, signal) {
  const s = await sodium();
  const l = await waitFor(id, (x) => x.sealed, signal);
  if (!genuine(s, l.sealed_mac, macOf(s, secret, "keys", user, id, l.sealed))) throw new Error(tr("Those keys couldn't be verified, so they weren't used. Try again with a new code"));
  const p = JSON.parse(s.to_string(s.crypto_box_seal_open(dec(s, l.sealed), pair.publicKey, pair.privateKey)));
  if (p.c !== id) throw new Error(tr("Those keys were for another code"));
  const found = await importKeys(user, p.keys);
  cancel(id);
  return found;
}

/** Shows a code. Resolves to { id, text, done }: `done` resolves to how many keys arrived. */
export async function askWithCode(user, signal) {
  const [s, device] = [await sodium(), await needDevice(user)];
  const id = await start({ side: "new", device_id: device.id });
  const pair = s.crypto_box_keypair();
  const secret = s.randombytes_buf(SECRET);
  const both = new Uint8Array([...secret, ...pair.publicKey]);
  return { id, text: toText(s, "new", id, both), done: receive(user, id, secret, pair, signal) };
}

/** Answers the code of a device that has the keys. Resolves once they arrived. */
export async function askByScan(user, code, signal) {
  const [s, device] = [await sodium(), await needDevice(user)];
  const pair = s.crypto_box_keypair();
  const publicKey = enc(s, pair.publicKey);
  await api(`/e2ee/links/${code.id}/offer`, { method: "POST", body: { device_id: device.id, public_key: publicKey, mac: macOf(s, code.secret, "offer", user, code.id, `${device.id}|${publicKey}`) } });
  return receive(user, code.id, code.secret, pair, signal);
}

/* ---------- On the device that has the keys ---------- */

/** Shows a code. `asked` resolves to the request of the device that scanned it. */
export async function offerWithCode(user, signal) {
  const s = await sodium();
  const id = await start({ side: "old" });
  const secret = s.randombytes_buf(SECRET);
  const asked = waitFor(id, (l) => l.public_key, signal).then((l) => {
    if (!genuine(s, l.key_mac, macOf(s, secret, "offer", user, id, `${l.device_id}|${l.public_key}`))) throw new Error(tr("That device couldn't be verified. Try again with a new code"));
    return { id, secret, publicKey: l.public_key, label: l.label, since: l.device_since };
  });
  return { id, text: toText(s, "old", id, secret), asked };
}

/** The request behind a new device's code. */
export async function requestOf(code) {
  const l = await api(`/e2ee/links/${code.id}`);
  return { id: code.id, secret: code.secret, publicKey: code.publicKey, label: l.label, since: l.device_since };
}

/** Yes: seals every key this device has for the new one. */
export async function approve(user, request) {
  const s = await sodium();
  const inside = JSON.stringify({ v: 1, c: request.id, keys: await exportKeys(user) });
  const sealed = enc(s, s.crypto_box_seal(s.from_string(inside), dec(s, request.publicKey)));
  await api(`/e2ee/links/${request.id}/keys`, { method: "POST", body: { sealed, mac: macOf(s, request.secret, "keys", user, request.id, sealed) } });
}
