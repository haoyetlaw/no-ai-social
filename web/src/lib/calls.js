/**
 * One-to-one voice and video calls with WebRTC.
 *
 * The caller rings through the API; once the other person picks up, the caller's tab
 * makes the WebRTC offer and the two tabs swap offer, answer and ICE candidates through
 * the API's WebSocket. Media then flows browser to browser (or through the TURN relay),
 * encrypted by WebRTC's DTLS-SRTP. The offer and answer carry the DTLS fingerprints, so
 * we seal them with the same device keys as encrypted messages: the server can't swap
 * them for its own without the seal failing.
 *
 * Anything on the way can get lost, so nothing here waits for one message to arrive. Until the
 * two are connected, the caller's side sends its offer again (`tick`), and an offer that comes
 * twice is answered twice. Each new offer has a number (`n`); answers and candidates carry the
 * number of the offer they belong to.
 */
import { useSyncExternalStore } from "react";
import { api } from "./api";
import { getCallMedia, getMedia, giveTracks, insist, lastWords, loadIceServers, onAnyCall, registerLine, startTone, stopTone, switchCamera, unwrapDescription, watchDevices, wrapDescription } from "./callMedia";
import { onForget } from "./cache";
import { onSignOut } from "./goodbye";
import { clientId, live } from "./live";
import { toast } from "./toast";
import { tr } from "./tr";

const RING_TIMEOUT = 45_000;
/** A call that was answered but never connects ends after this long. */
const CONNECT_TIMEOUT = 40_000;
/** So does one whose connection broke and doesn't come back. */
const LOST_TIMEOUT = 30_000;
const RESEND = 4000; // an offer without an answer is sent again after this long
const RETRY = 10_000; // and one that doesn't lead to a connection makes room for a new one
const CHECK_IN = 30_000;

let state = { phase: "idle" };
const listeners = new Set();
function set(patch) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}
export function useCall() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state
  );
}

registerLine(() => state.phase !== "idle" && state.phase !== "ended");

let me = null;
/** The connection: { pc, n, ready, ice, since, tried, sent, queue }. */
let link = null;
let early = []; // signals that arrived before this tab's connection was ready
let ringTimer = null;
let ringUntil = 0;
let timers = [];
let attempt = 0; // changes when a call is started or ended, so slow steps notice they're too late

/** The last we heard about each call, for news that's faster than the answer it belongs to. */
const news = new Map();
function remember(id, ev) {
  news.delete(id);
  news.set(id, ev);
  if (news.size > 20) news.delete(news.keys().next().value);
}

const isCaller = () => state.call?.caller?.id === me?.id && state.call?.caller_client === clientId;
const other = () => (state.call?.caller?.id === me?.id ? state.call?.callee : state.call?.caller);
const endWords = (status) => (status === "declined" ? tr("Declined") : status !== "missed" ? tr("Call ended") : state.phase === "outgoing" ? tr("No answer") : tr("Missed call"));

/* ---------- Signaling ---------- */

function send(data, wanted = () => true) {
  const id = state.call?.id;
  if (!id || !link) return;
  return insist(`/calls/${id}/signal`, { client_id: clientId, data }, () => state.call?.id === id && link && wanted()).catch(() => {});
}
const tellMedia = () => {
  const { mic, cam } = state;
  send({ kind: "media", mic, cam }, () => state.mic === mic && state.cam === cam);
};

const later = (l, job) => (l.queue = l.queue.then(() => link === l && job()).catch(() => {}));

async function sendDescription(l) {
  const { type, sdp } = l.pc.localDescription;
  l.sent = Date.now();
  const { sealed, data } = await wrapDescription(me, state.call.conversation_id, other()?.id, { c: state.call.id, n: l.n, type, sdp });
  if (link !== l) return;
  if (sealed !== state.sealedOut) set({ sealedOut: sealed });
  await send(data, () => link === l);
}

/** The first offer, and later ones that look for a new way through. */
function offer(l) {
  l.tried = l.sent = Date.now();
  return later(l, async () => {
    l.n++;
    await giveTracks(l.pc, state.localStream);
    await l.pc.setLocalDescription(await l.pc.createOffer({ iceRestart: l.n > 1 }));
    await sendDescription(l);
  });
}

async function addIce(l, list) {
  for (const d of list) {
    if (d.n === undefined || d.n === l.ready) await l.pc.addIceCandidate(d.candidate).catch(() => {});
    else if (d.n > l.ready) l.ice.push(d); // it was faster than its offer or answer
  }
}

function onSignal(data) {
  if (!link) {
    if (state.phase === "connecting") early.push(data);
    return;
  }
  const l = link;
  if (data.kind === "media") return set({ remoteMic: data.mic, remoteCam: data.cam });
  later(l, async () => {
    if (data.kind === "ice") {
      if (l.ready) await addIce(l, [data]);
      else l.ice.push(data);
      return;
    }
    if (data.kind !== "sealed" && data.kind !== "description") return;
    let read;
    try {
      read = await unwrapDescription(me, state.call.conversation_id, other()?.id, data);
      if (read.sealed && read.payload.c !== state.call?.id) throw new Error("wrong call");
    } catch (e) {
      // Couldn't look up their key just now: it comes again. Anything else means it isn't theirs.
      if (link === l && e.status === undefined) hangUp(tr("The call couldn't be secured"));
      return;
    }
    if (link !== l) return;
    const { sealed, payload: d } = read;
    // A call that started sealed doesn't go on with unsealed keys.
    if (!sealed && state.sealedIn) return;
    if (d.type !== (isCaller() ? "answer" : "offer")) return;
    // Tabs from before offers had numbers don't send them.
    if (d.type === "answer") {
      if (l.pc.signalingState !== "have-local-offer" || (d.n ?? l.n) !== l.n) return;
    } else {
      // The same one again: they don't have our answer.
      if (d.n ? d.n === l.ready : l.pc.remoteDescription?.sdp === d.sdp) return sendDescription(l);
      if (d.n < l.ready) return;
    }
    await l.pc.setRemoteDescription({ type: d.type, sdp: d.sdp });
    l.ready = d.n || l.ready + 1;
    set({ sealedIn: sealed });
    if (d.type === "offer") {
      l.n = l.ready;
      await giveTracks(l.pc, state.localStream);
      await l.pc.setLocalDescription();
      await sendDescription(l);
    }
    await addIce(l, l.ice.splice(0));
  });
}

let making = false;

/** Connects the two sides of an answered call. */
async function connect() {
  if (link || making) return;
  const mine = attempt;
  making = true;
  const servers = await loadIceServers().catch(() => []);
  making = false;
  // Over already. When another call was answered meanwhile, it waited for this.
  if (mine !== attempt) return state.phase === "connecting" && state.call?.callee_client ? connect() : undefined;
  const pc = new RTCPeerConnection({ iceServers: servers });
  const l = (link = { pc, n: 0, ready: 0, ice: [], since: Date.now(), tried: 0, sent: 0, queue: Promise.resolve() });
  const remote = new MediaStream();
  set({ remoteStream: remote });
  pc.ontrack = (e) => {
    if (!remote.getTracks().includes(e.track)) remote.addTrack(e.track);
    set({ remoteVersion: (state.remoteVersion || 0) + 1 });
  };
  pc.onicecandidate = (e) => e.candidate && send({ kind: "ice", n: l.n, candidate: e.candidate.toJSON() }, () => link === l);
  pc.onconnectionstatechange = () => {
    if (link !== l) return;
    const s = pc.connectionState;
    if (s === "connected") {
      l.since = 0;
      set({ phase: "connected", connectedAt: state.connectedAt || Date.now(), reconnecting: false });
      tellMedia();
    } else if (s === "disconnected" || s === "failed") {
      l.since ||= Date.now();
      if (state.phase === "connected") set({ reconnecting: true });
      if (s === "failed") l.tried = 0; // no use waiting
    }
  };
  if (isCaller()) {
    // Room for sound and picture from the start, so turning a camera on later needs no new setup.
    pc.addTransceiver("audio", { direction: "sendrecv" });
    if (state.call.kind === "video") pc.addTransceiver("video", { direction: "sendrecv" });
    offer(l);
  }
  tellMedia();
  checkIn();
  timers = [setInterval(checkIn, CHECK_IN), setInterval(tick, 1000)];
  early.splice(0).forEach(onSignal);
}

/** Runs during a call: repairs the connection, and ends a call that can't be repaired. */
function tick() {
  const l = link;
  if (!l?.since) return;
  const now = Date.now();
  if (now - l.since > (state.phase === "connected" ? LOST_TIMEOUT : CONNECT_TIMEOUT)) return void hangUp(state.phase === "connected" ? tr("Connection lost") : tr("Couldn't connect"));
  if (!isCaller()) return;
  const waiting = l.pc.signalingState === "have-local-offer";
  // A short break often mends itself, so the first new offer waits a little too.
  if (now - Math.max(l.tried, l.pc.connectionState === "failed" ? 0 : l.since) > RETRY) offer(l);
  else if (waiting && now - l.sent > RESEND) {
    l.sent = now;
    later(l, () => l.pc.signalingState === "have-local-offer" && sendDescription(l));
  }
}

/** Tells the server we're still here, and hears whether the call is still going. */
async function checkIn() {
  const id = state.call?.id;
  const r = await api(`/calls/${id}/alive`, { method: "POST" }).catch(() => null);
  if (r && !r.active && link && state.call?.id === id) catchUp();
}

let again = null;
/**
 * The live connection dropped and came back, such as when a phone moves from Wi-Fi to mobile
 * data. Anything sent in between is lost: find out if the call ended, and if we're still in
 * it, have the caller's side look for a new way through.
 */
async function catchUp() {
  clearTimeout(again);
  if (state.phase === "idle" || state.phase === "ended") return ringIfCalled();
  if (!state.call?.id) return;
  const id = state.call.id;
  let c;
  try {
    c = await api(`/calls/${id}`);
  } catch (e) {
    if (state.call?.id !== id) return;
    if (e.status === 404) cleanup(tr("Call ended"));
    else again = setTimeout(catchUp, 3000);
    return;
  }
  if (state.call?.id !== id || state.phase === "ended") return;
  if (!["ringing", "active"].includes(c.status)) return cleanup(endWords(c.status));
  if (c.status === "active" && ["outgoing", "incoming"].includes(state.phase)) return onAccepted(c);
  if (link?.since && isCaller()) offer(link);
}

/* ---------- Actions ---------- */

function cleanup(note) {
  const starting = state.phase === "starting";
  attempt++;
  stopTone();
  clearTimeout(ringTimer);
  clearTimeout(again);
  timers.forEach(clearInterval);
  timers = [];
  const pc = link?.pc;
  link = null;
  pc?.close();
  early = [];
  state.localStream?.getTracks().forEach((t) => t.stop());
  set({ phase: note ? "ended" : "idle", note: note || "", localStream: null, remoteStream: null, reconnecting: false });
  const now = attempt;
  if (note) setTimeout(() => now === attempt && state.phase === "ended" && set({ phase: "idle", call: null, note: "" }), 2500);
  // Someone may have called while we were busy starting this one.
  if (starting) ringIfCalled();
}

/** Uses `stream` for this call, and keeps going when a microphone or camera is unplugged. */
function takeStream(stream) {
  set({ localStream: stream, cam: stream.getVideoTracks().length > 0 });
  stream.getAudioTracks().forEach((t) => (t.enabled = state.mic));
  watch();
}
const redraw = () => set({ localVersion: (state.localVersion || 0) + 1 });
const giveAll = () => {
  const l = link;
  // Before the first offer there's nothing to give them to: making it does that.
  if (l) later(l, () => giveTracks(l.pc, state.localStream));
};
function watch() {
  const stream = state.localStream;
  watchDevices(stream, {
    mic: () => state.mic,
    give: giveAll,
    lost: (kind) => {
      set({ [kind === "audio" ? "mic" : "cam"]: false });
      redraw();
      tellMedia();
    },
    isOver: () => state.localStream !== stream,
  });
}

const FRESH = { note: "", mic: true, sealedIn: null, sealedOut: null, connectedAt: null, remoteMic: true, remoteCam: true, facing: "user" };

/** Starts a call from a one-to-one chat. Throws with a readable message. */
export async function startCall(user, conv, kind) {
  if (onAnyCall()) throw new Error(tr("You're already in a call"));
  me = user;
  const peer = conv.members.find((m) => m.id !== user.id);
  set({ ...FRESH, phase: "starting", call: { conversation_id: conv.id, kind, caller: user, callee: peer }, cam: kind === "video" });
  const mine = ++attempt;
  const over = () => mine !== attempt;
  try {
    const { stream, note } = await getCallMedia(kind === "video", over);
    // Hung up while the browser was still asking for the microphone.
    if (over()) return stream.getTracks().forEach((t) => t.stop());
    takeStream(stream);
    const call = await insist(`/conversations/${conv.id}/calls`, { kind, client_id: clientId }, () => !over());
    if (over()) return void insist(`/calls/${call.id}/end`).catch(() => {});
    if (note) toast(note);
    if (call.callee?.id === me.id) return pickedUp(call); // they were calling us at the same moment
    set({ call, phase: "outgoing" });
    const last = news.get(call.id);
    if (last?.event === "ended") return cleanup(endWords(last.status));
    if (last || call.status === "active") return onAccepted(last?.call || call);
    startTone("outgoing");
    ringTimer = setTimeout(() => state.phase === "outgoing" && hangUp(tr("No answer")), RING_TIMEOUT + 5000);
  } catch (e) {
    if (over()) return;
    cleanup();
    if (state.phase === "idle") set({ call: null });
    throw e;
  }
}

/** This tab answered: the caller's side makes the first offer. */
function pickedUp(call) {
  // A voice call stays one, also for someone who was just starting a video call.
  if (call.kind !== "video") {
    state.localStream.getVideoTracks().forEach((t) => (t.stop(), state.localStream.removeTrack(t)));
    set({ cam: false });
  }
  set({ call, phase: "connecting" });
  if (news.get(call.id)?.event === "ended") return cleanup(tr("Call ended"));
  return connect();
}

export async function accept() {
  if (state.phase !== "incoming") return;
  stopTone();
  clearTimeout(ringTimer);
  set({ phase: "connecting" });
  const mine = ++attempt;
  const over = () => mine !== attempt;
  const { id, kind } = state.call;
  let got;
  try {
    got = await getCallMedia(kind === "video", over);
  } catch (e) {
    if (over()) return;
    // It goes on ringing, here for another try and on their other devices.
    toast(e.message);
    set({ phase: "incoming" });
    return keepRinging();
  }
  // They gave up while the browser was still asking for the microphone.
  if (over()) return got.stream.getTracks().forEach((t) => t.stop());
  takeStream(got.stream);
  try {
    const call = await insist(`/calls/${id}/accept`, { client_id: clientId }, () => !over());
    if (over()) return;
    if (got.note) toast(got.note);
    await pickedUp(call);
  } catch (e) {
    if (over()) return;
    // The server may have heard us after all, and they'd wait for nothing.
    if (e.status !== 409) insist(`/calls/${id}/end`).catch(() => {});
    cleanup(e.message || tr("Couldn't answer"));
  }
}

export function decline() {
  if (!state.call) return;
  insist(`/calls/${state.call.id}/decline`).catch(() => {});
  cleanup();
  set({ call: null });
}

export function hangUp(note = tr("Call ended")) {
  const told = state.call?.id && insist(`/calls/${state.call.id}/end`).catch(() => {});
  cleanup(note);
  return told;
}

let switching = false;
/** Turns a device in the call's stream on. Resolves to false when the call ended meanwhile. */
async function add(kind) {
  const stream = state.localStream;
  const s = await getMedia(kind === "audio" ? {} : { audio: false, video: true });
  if (state.localStream !== stream || stream.getTracks().some((t) => t.kind === kind)) {
    s.getTracks().forEach((t) => t.stop());
    return state.localStream === stream;
  }
  s.getTracks().forEach((t) => stream.addTrack(t));
  watch();
  giveAll();
  return true;
}

/** Mutes or unmutes. When the microphone was unplugged, unmuting looks for one. */
export async function toggleMic() {
  if (switching) return;
  const on = !state.mic;
  if (on && state.localStream && !state.localStream.getAudioTracks().length) {
    switching = true;
    try {
      if (!(await add("audio"))) return;
    } finally {
      switching = false;
    }
  }
  state.localStream?.getAudioTracks().forEach((t) => (t.enabled = on));
  set({ mic: on });
  tellMedia();
}

/** Turns the camera itself on or off, not only the picture. */
export async function toggleCam() {
  const stream = state.localStream;
  if (switching || !stream) return;
  switching = true;
  try {
    if (state.cam) {
      stream.getVideoTracks().forEach((t) => (t.stop(), stream.removeTrack(t)));
      giveAll();
    } else if (!(await add("video"))) return;
    set({ cam: stream.getVideoTracks().length > 0, facing: "user" });
    redraw();
    tellMedia();
  } finally {
    switching = false;
  }
}

/** Front and back camera on phones. */
export async function flipCamera() {
  const local = state.localStream;
  if (switching || !local) return;
  switching = true;
  try {
    const sender = link?.pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender;
    const facing = await switchCamera(local, { on: true, give: (t) => sender?.replaceTrack(t), isOver: () => state.localStream !== local });
    if (state.localStream !== local) return;
    watch();
    set({ facing: facing || state.facing, cam: local.getVideoTracks().length > 0 });
    redraw();
    tellMedia();
  } finally {
    switching = false;
  }
}

/* ---------- Live events ---------- */

let started = false;

function ring(c) {
  if (onAnyCall() || news.has(c.id)) return; // over, or answered elsewhere, before we heard of it
  attempt++;
  set({ ...FRESH, phase: "incoming", call: c });
  ringUntil = Date.now() + RING_TIMEOUT + 5000;
  keepRinging();
}

function keepRinging() {
  const { id } = state.call;
  startTone("incoming");
  clearTimeout(ringTimer);
  ringTimer = setTimeout(() => state.phase === "incoming" && state.call?.id === id && cleanup(tr("Missed call")), ringUntil - Date.now());
}

/** Rings for a call that started before this tab was listening, or while it was busy. */
async function ringIfCalled() {
  if (!me) return;
  const c = (await api("/calls/active").catch(() => null))?.call;
  if (!c || c.status !== "ringing") return;
  if (c.caller?.id !== me?.id) ring(c);
  // One of ours that we gave up on because the server's answer never came.
  else if (c.caller_client === clientId && !onAnyCall()) insist(`/calls/${c.id}/end`).catch(() => {});
}

function onAccepted(c) {
  if (c.caller?.id === me.id && c.caller_client === clientId) {
    if (state.phase !== "outgoing") return; // heard twice
    stopTone();
    clearTimeout(ringTimer);
    set({ call: c, phase: "connecting" });
    connect();
  } else if (c.callee_client !== clientId) {
    // Picked up in another tab or on another device.
    cleanup();
    set({ call: null });
  }
}

/** Hooks calls up to the live connection. Call once when signed in. */
export function startCalls(user) {
  me = user;
  if (started) return () => {};
  started = true;
  const off = live.on((ev) => {
    if (ev.type === "reconnected") return void catchUp();
    if (ev.type !== "call") return;
    if (ev.event === "ring") {
      const c = ev.call;
      if (c.caller?.id !== me.id) ring(c);
      return;
    }
    if (ev.event === "accepted" || ev.event === "ended") remember(ev.call?.id || ev.call_id, ev);
    if (!state.call || (ev.call?.id || ev.call_id) !== state.call.id) return;
    if (ev.event === "accepted") {
      onAccepted(ev.call);
    } else if (ev.event === "signal") {
      if (ev.to_client === clientId) onSignal(ev.data);
    } else if (ev.event === "ended") {
      if (state.phase === "idle" || state.phase === "ended") return;
      cleanup(endWords(ev.status));
    }
  });
  // A tab that closes mid-call hangs up, so the other side isn't left waiting.
  const bye = () => {
    if (state.call?.id && ["outgoing", "connecting", "connected"].includes(state.phase)) {
      lastWords(`/calls/${state.call.id}/end`);
    }
  };
  window.addEventListener("pagehide", bye);
  // A call that was ringing when this tab opened.
  ringIfCalled();
  return () => {
    off();
    window.removeEventListener("pagehide", bye);
    started = false;
  };
}

// Signing out, or being signed out, ends the call and lets go of the microphone and camera.
// A call that only rings here keeps ringing on their other devices.
const inCall = () => ["starting", "outgoing", "connecting", "connected"].includes(state.phase);
onSignOut(() => inCall() && hangUp());
onForget(() => {
  if (state.phase === "idle") return;
  cleanup();
  set({ call: null });
});
