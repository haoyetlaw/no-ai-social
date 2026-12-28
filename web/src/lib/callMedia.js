/**
 * What one-to-one calls (calls.js) and group calls (groupCalls.js) share: the
 * microphone and camera, relay logins, ring tones, and sealing the connection's keys.
 */
import { api, WEB_HEADERS } from "./api";
import { chatKeys, openLarge, sealLarge } from "./e2ee";
import { toast } from "./toast";
import { tr } from "./tr";

/** Tells the server something while the tab closes, when normal requests are cut off. */
export const lastWords = (path, body = {}) =>
  void fetch(`/api${path}`, { method: "POST", keepalive: true, headers: { ...WEB_HEADERS, "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});

const passing = (e) => e.status === 0 || e.status === 429 || e.status >= 500;

/**
 * POSTs something a call depends on, a few times when the connection fails, as it does for a
 * moment when a phone moves from Wi-Fi to mobile data. Only for things that are fine to do twice.
 * Stops trying when it's no longer `wanted`.
 */
export async function insist(path, body = {}, wanted = () => true) {
  for (let i = 0; ; i++) {
    try {
      return await api(path, { method: "POST", body });
    } catch (e) {
      if (i === 3 || !passing(e)) throw e;
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
      if (!wanted()) throw e;
    }
  }
}

/* ---------- One call at a time ---------- */

const lines = [];
/** Each kind of call says here when it's using the line. */
export const registerLine = (busy) => lines.push(busy);
export const onAnyCall = () => lines.some((busy) => busy());

/* ---------- Sounds (made on the fly, no files) ---------- */

let tone = null;
let speaker = null;

const getSpeaker = () => (speaker ||= new (window.AudioContext || window.webkitAudioContext)());

// A page may only make sound after a tap. Safari remembers that per AudioContext, so the first tap
// anywhere readies the one that rings later, when a call comes in without any tap.
const READY = ["pointerup", "touchend", "keydown"];
function ready() {
  try {
    const ctx = getSpeaker();
    ctx.resume().then(() => {
      READY.forEach((e) => window.removeEventListener(e, ready, true));
      if (!tone) ctx.suspend();
    }, () => {});
  } catch {
    // No sound here at all.
  }
}
READY.forEach((e) => window.addEventListener(e, ready, true));

export function startTone(kind) {
  stopTone();
  try {
    const ctx = getSpeaker();
    ctx.resume().catch(() => {});
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    const osc = ctx.createOscillator();
    osc.frequency.value = kind === "incoming" ? 660 : 440;
    osc.connect(gain);
    osc.start();
    // Incoming: two short rings every 2 s. Outgoing: one long tone every 3 s.
    const beat = () => {
      const t = ctx.currentTime;
      const on = (a, b) => {
        gain.gain.setValueAtTime(0.08, t + a);
        gain.gain.setValueAtTime(0, t + b);
      };
      if (kind === "incoming") {
        on(0, 0.35);
        on(0.5, 0.85);
      } else on(0, 1.2);
    };
    beat();
    const timer = setInterval(beat, kind === "incoming" ? 2000 : 3000);
    tone = { ctx, osc, gain, timer };
  } catch {
    tone = null;
  }
}

export function stopTone() {
  if (!tone) return;
  clearInterval(tone.timer);
  tone.osc.stop();
  tone.gain.disconnect();
  tone.ctx.suspend().catch(() => {});
  tone = null;
}

/* ---------- Microphone and camera ---------- */

export const VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 } };

export async function getMedia({ audio = true, video = false }) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(location.protocol === "https:" || location.hostname === "localhost" ? tr("This browser can't make calls") : tr("Calls need the site to be opened over https"));
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: audio && { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video && { ...VIDEO, facingMode: "user" },
    });
  } catch (e) {
    if (e.name === "NotAllowedError") throw new Error(audio ? (video ? tr("Allow camera and microphone access to call") : tr("Allow microphone access to call")) : tr("Allow camera access to turn it on"));
    if (e.name === "NotFoundError") throw new Error(!audio ? tr("No camera found") : video ? tr("No camera or microphone found") : tr("No microphone found"));
    throw new Error(!audio ? tr("Couldn't start your camera") : video ? tr("Couldn't start your camera or microphone") : tr("Couldn't start your microphone"));
  }
}

/** The microphone, and the camera when it's wanted and works: no camera shouldn't keep anyone out. */
export async function getCallMedia(camera, isOver) {
  try {
    return { stream: await getMedia({ video: camera }) };
  } catch (e) {
    if (!camera || isOver()) throw e;
    const stream = await getMedia({}).catch(() => Promise.reject(e));
    return { stream, note: tr("Joined without your camera, because it couldn't be started") };
  }
}

/** Gives a connection the microphone and camera in `stream`. */
export const giveTracks = (pc, stream) =>
  Promise.all(
    pc.getTransceivers().map((t) => {
      if (t.direction !== "sendrecv") t.direction = "sendrecv";
      return t.sender.replaceTrack(stream?.getTracks().find((x) => x.kind === t.receiver.track.kind) || null);
    })
  );

/**
 * Notices when a microphone or camera in `stream` is unplugged or taken away. For a microphone it
 * looks for another one first. `give()` hands the stream to the call again, `lost(kind)` says
 * that there's nothing left to send, and `isOver()` that the call ended.
 */
export function watchDevices(stream, { mic, give, lost, isOver }) {
  for (const track of stream.getTracks()) {
    if (track.watched) continue;
    track.watched = true;
    // Browsers don't fire this for tracks we stop ourselves.
    track.addEventListener("ended", async () => {
      if (isOver() || !stream.getTracks().includes(track)) return;
      stream.removeTrack(track);
      if (track.kind === "audio") {
        const next = (await getMedia({}).catch(() => null))?.getAudioTracks()[0];
        // It ended, or Unmute found a microphone meanwhile.
        if (isOver() || stream.getAudioTracks().length) return next?.stop();
        if (next) {
          next.enabled = mic();
          stream.addTrack(next);
          watchDevices(stream, { mic, give, lost, isOver });
          return give();
        }
      }
      give();
      lost(track.kind);
      toast(track.kind === "audio" ? tr("Your microphone stopped working") : tr("Your camera stopped working"));
    });
  }
}

/**
 * Switches `stream` between the front and back camera. `give(track)` hands the new one to
 * the call; `isOver()` says the call ended meanwhile. Resolves to which way the camera faces.
 */
export async function switchCamera(stream, { on, give, isOver }) {
  const track = stream?.getVideoTracks()[0];
  if (!track) return null;
  const facing = track.getSettings().facingMode === "environment" ? "user" : "environment";
  const turnOn = async (mode) => {
    const s = await navigator.mediaDevices.getUserMedia({ video: { ...VIDEO, facingMode: mode } });
    const next = s.getVideoTracks()[0];
    if (isOver()) {
      next.stop();
      return null;
    }
    next.enabled = on;
    await give(next);
    stream.addTrack(next);
    return next.getSettings().facingMode || mode;
  };
  // Most phones can't have both cameras on, so the first one has to stop before the second starts.
  track.stop();
  stream.removeTrack(track);
  try {
    return await turnOn(facing);
  } catch {
    return turnOn(facing === "user" ? "environment" : "user").catch(() => null); // only one camera: turn it back on
  }
}

/* ---------- Finding a way through ---------- */

let iceServers = null;

export async function loadIceServers() {
  if (iceServers && Date.now() < iceServers.until) return iceServers.list;
  const r = await api("/calls/ice-servers");
  iceServers = { list: r.ice_servers, until: Date.now() + (r.ttl - 600) * 1000 };
  return r.ice_servers;
}

/* ---------- Offers and answers, sealed ---------- */

/**
 * Offers and answers carry the fingerprints of the keys that encrypt the call. We seal them for
 * the other person's devices, like a message, so the server can't swap in its own and listen.
 * Resolves to what to send. `sealed` is false when they have no key to seal for.
 */
export async function wrapDescription(user, convId, to, payload) {
  const box = await sealLarge(user, convId, payload, { to }).catch((e) => {
    // Only a bad connection right now: that's no reason to send it unsealed. The caller tries again.
    if (passing(e)) throw e;
    return null;
  });
  return box ? { sealed: true, data: { kind: "sealed", ...box } } : { sealed: false, data: { kind: "description", ...payload } };
}

/** Opens what wrapDescription made. Throws when it isn't really from `from`. */
export async function unwrapDescription(user, convId, from, data) {
  if (data.kind === "description") return { sealed: false, payload: data };
  // The sender's key comes from the chat's key list, never from the message itself.
  const find = async (opts) => {
    const m = (await chatKeys(convId, opts)).members.find((x) => x.user_id === from);
    return [...(m?.devices || []), ...(m?.past_devices || [])].find((d) => d.id === data.sender_device);
  };
  // They may be calling from a device that's newer than our list.
  const device = (await find()) || (await find({ fresh: true }));
  if (!device) throw new Error("unknown device");
  return { sealed: true, payload: await openLarge(user, convId, { senderId: from, senderKey: device.public_key, ...data }) };
}
