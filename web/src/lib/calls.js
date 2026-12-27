/**
 * One-to-one voice and video calls with WebRTC.
 *
 * The caller rings through the API; once the other person picks up, the caller's tab
 * makes the WebRTC offer and the two tabs swap offer, answer and ICE candidates through
 * the API's WebSocket. Media then flows browser to browser (or through the TURN relay),
 * encrypted by WebRTC's DTLS-SRTP. The offer and answer carry the DTLS fingerprints, so
 * we seal them with the same device keys as encrypted messages: the server can't swap
 * them for its own without the seal failing.
 */
import { useSyncExternalStore } from "react";
import { api } from "./api";
import { getMedia, lastWords, loadIceServers, onAnyCall, registerLine, startTone, stopTone, switchCamera, unwrapDescription, wrapDescription } from "./callMedia";
import { onForget } from "./cache";
import { onSignOut } from "./goodbye";
import { clientId, live } from "./live";
import { tr } from "./tr";

const RING_TIMEOUT = 45_000;
/** A call that was answered but never connects ends after this long. */
const CONNECT_TIMEOUT = 40_000;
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
let pc = null;
let pendingIce = [];
let early = []; // signals that arrived before this tab's connection was ready
let restartTimer = null;
let ringTimer = null;
let connectTimer = null;
let aliveTimer = null;
let attempt = 0; // changes when a call is started or ended, so slow steps notice they're too late

/* ---------- Signaling ---------- */

const send = (data) =>
  state.call &&
  api(`/calls/${state.call.id}/signal`, { method: "POST", body: { client_id: clientId, data } }).catch(() => {});

const other = () => (state.call?.caller?.id === me?.id ? state.call?.callee : state.call?.caller);

async function sendDescription(desc) {
  const { sealed, data } = await wrapDescription(me, state.call.conversation_id, other()?.id, { c: state.call.id, type: desc.type, sdp: desc.sdp });
  if (sealed) set({ sealedOut: true });
  send(data);
}

async function readDescription(data) {
  const { sealed, payload } = await unwrapDescription(me, state.call.conversation_id, other()?.id, data);
  // A call that started sealed must not continue with unsealed keys.
  if (!sealed && state.sealedIn) throw new Error("unsealed");
  if (sealed && payload.c !== state.call.id) throw new Error("wrong call");
  set({ sealedIn: sealed });
  return { type: payload.type, sdp: payload.sdp };
}

let making = false;

async function makePeer() {
  if (pc || making) return pc;
  making = true;
  const servers = await loadIceServers().catch(() => []);
  making = false;
  if (pc || !state.call) return pc;
  pc = new RTCPeerConnection({ iceServers: servers });
  pendingIce = [];
  const remote = new MediaStream();
  set({ remoteStream: remote });
  state.localStream?.getTracks().forEach((t) => pc.addTrack(t, state.localStream));
  pc.ontrack = (e) => {
    if (!remote.getTracks().includes(e.track)) remote.addTrack(e.track);
    set({ remoteStream: remote, remoteVersion: (state.remoteVersion || 0) + 1 });
  };
  pc.onicecandidate = (e) => e.candidate && send({ kind: "ice", candidate: e.candidate.toJSON() });
  pc.onconnectionstatechange = () => {
    const s = pc?.connectionState;
    if (s === "connected") {
      clearTimeout(restartTimer);
      clearTimeout(connectTimer);
      set({ phase: "connected", connectedAt: state.connectedAt || Date.now(), reconnecting: false });
    } else if (s === "disconnected" || s === "failed") {
      set({ reconnecting: true });
      // The caller tries a fresh connection; if nothing works in 20 s, the call ends.
      if (s === "failed" && isCaller()) pc.restartIce?.();
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => pc && pc.connectionState !== "connected" && hangUp(tr("Connection lost")), 20_000);
    }
  };
  if (isCaller()) {
    pc.onnegotiationneeded = async () => {
      try {
        await pc.setLocalDescription();
        await sendDescription(pc.localDescription);
      } catch {
        /* the next negotiation retries */
      }
    };
  }
  watch();
  for (const d of early.splice(0)) await onSignal(d);
  return pc;
}

/** Ends a call that never connects, and tells the server we're still here while it lasts. */
function watch() {
  clearTimeout(connectTimer);
  connectTimer = setTimeout(() => state.phase === "connecting" && hangUp(tr("Couldn't connect")), CONNECT_TIMEOUT);
  clearInterval(aliveTimer);
  const id = state.call.id;
  const checkIn = () => api(`/calls/${id}/alive`, { method: "POST" }).catch(() => {});
  checkIn();
  aliveTimer = setInterval(checkIn, CHECK_IN);
}

/**
 * The live connection dropped and came back, such as when a phone moves from Wi-Fi to mobile
 * data. Anything sent in between is lost: find out if the call ended, and if we're still in
 * it, have the caller's side send its offer again.
 */
async function catchUp() {
  if (state.phase === "idle" || state.phase === "ended") return ringIfCalled();
  if (!state.call?.id) return;
  const id = state.call.id;
  let c;
  try {
    c = await api(`/calls/${id}`);
  } catch {
    return;
  }
  if (state.call?.id !== id) return;
  if (!["ringing", "active"].includes(c.status)) return cleanup(c.status === "missed" ? tr("Missed call") : c.status === "declined" ? tr("Declined") : tr("Call ended"));
  if (state.phase === "outgoing" && c.status === "active") return onAccepted(c);
  if (state.phase === "incoming" && c.status === "active") return onAccepted(c);
  if (pc && isCaller() && pc.connectionState !== "connected") {
    if (pc.signalingState === "have-local-offer") sendDescription(pc.localDescription);
    else pc.restartIce?.();
  }
}

const isCaller = () => state.call?.caller?.id === me?.id && state.call?.caller_client === clientId;

async function onSignal(data) {
  if (!pc) {
    if (state.phase === "connecting") early.push(data);
    return;
  }
  try {
    if (data.kind === "ice") {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else pendingIce.push(data.candidate);
    } else if (data.kind === "media") {
      set({ remoteMic: data.mic, remoteCam: data.cam });
    } else if (data.kind === "sealed" || data.kind === "description") {
      const desc = await readDescription(data);
      // Ignore repeats: an answer we already applied, or an offer while one is in progress.
      if (desc.type === "answer" && pc.signalingState !== "have-local-offer") return;
      if (desc.type === "offer" && pc.signalingState !== "stable") return;
      if (desc.type === "offer" && pc.remoteDescription?.sdp === desc.sdp) return;
      await pc.setRemoteDescription(desc);
      for (const c of pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      if (desc.type === "offer") {
        await pc.setLocalDescription();
        await sendDescription(pc.localDescription);
      }
    }
  } catch {
    if (pc) hangUp(tr("The call couldn't be secured"));
  }
}

/* ---------- Actions ---------- */

function cleanup(note) {
  attempt++;
  stopTone();
  clearTimeout(connectTimer);
  clearInterval(aliveTimer);
  clearTimeout(restartTimer);
  clearTimeout(ringTimer);
  pc?.close();
  pc = null;
  early = [];
  state.localStream?.getTracks().forEach((t) => t.stop());
  set({ phase: note ? "ended" : "idle", note: note || "", localStream: null, remoteStream: null, reconnecting: false });
  if (note) setTimeout(() => state.phase === "ended" && set({ phase: "idle", call: null, note: "" }), 2500);
}

/** Starts a call from a one-to-one chat. Throws with a readable message. */
export async function startCall(user, conv, kind) {
  if (onAnyCall()) throw new Error(tr("You're already in a call"));
  me = user;
  const peer = conv.members.find((m) => m.id !== user.id);
  set({ phase: "starting", call: { conversation_id: conv.id, kind, caller: user, callee: peer }, mic: true, cam: kind === "video", note: "", sealedIn: null, sealedOut: null, connectedAt: null, remoteMic: true, remoteCam: true, facing: "user" });
  const mine = ++attempt;
  let stream;
  try {
    stream = await getMedia({ video: kind === "video" });
  } catch (e) {
    if (mine !== attempt) return;
    set({ phase: "idle", call: null });
    throw e;
  }
  // Hung up while the browser was still asking for the microphone.
  if (mine !== attempt) return stream.getTracks().forEach((t) => t.stop());
  set({ localStream: stream });
  try {
    const call = await api(`/conversations/${conv.id}/calls`, { method: "POST", body: { kind, client_id: clientId } });
    if (mine !== attempt) return void api(`/calls/${call.id}/end`, { method: "POST" }).catch(() => {});
    set({ call, phase: "outgoing" });
    startTone("outgoing");
    ringTimer = setTimeout(() => state.phase === "outgoing" && hangUp(tr("No answer")), RING_TIMEOUT + 5000);
  } catch (e) {
    if (mine !== attempt) return;
    cleanup();
    set({ call: null });
    throw e;
  }
}

export async function accept() {
  if (state.phase !== "incoming") return;
  stopTone();
  clearTimeout(ringTimer);
  set({ phase: "connecting" });
  const mine = ++attempt;
  try {
    const stream = await getMedia({ video: state.call.kind === "video" });
    // They gave up while the browser was still asking for the microphone.
    if (mine !== attempt) return stream.getTracks().forEach((t) => t.stop());
    set({ localStream: stream, mic: true, cam: state.call.kind === "video" });
    const call = await api(`/calls/${state.call.id}/accept`, { method: "POST", body: { client_id: clientId } });
    if (mine !== attempt) return;
    set({ call });
    await makePeer();
  } catch (e) {
    if (mine !== attempt) return;
    if (state.call) api(`/calls/${state.call.id}/decline`, { method: "POST" }).catch(() => {});
    cleanup(e.message || tr("Couldn't answer"));
  }
}

export function decline() {
  if (!state.call) return;
  api(`/calls/${state.call.id}/decline`, { method: "POST" }).catch(() => {});
  cleanup();
  set({ call: null });
}

export function hangUp(note = tr("Call ended")) {
  const told = state.call?.id && api(`/calls/${state.call.id}/end`, { method: "POST" }).catch(() => {});
  cleanup(note);
  return told;
}

export function toggleMic() {
  const on = !state.mic;
  state.localStream?.getAudioTracks().forEach((t) => (t.enabled = on));
  set({ mic: on });
  send({ kind: "media", mic: on, cam: state.cam });
}

export function toggleCam() {
  const on = !state.cam;
  state.localStream?.getVideoTracks().forEach((t) => (t.enabled = on));
  set({ cam: on });
  send({ kind: "media", mic: state.mic, cam: on });
}

/** Front and back camera on phones. */
export async function flipCamera() {
  const local = state.localStream;
  const sender = pc?.getSenders().find((x) => x.track?.kind === "video");
  const facing = await switchCamera(local, { on: state.cam, give: (t) => sender?.replaceTrack(t), isOver: () => state.localStream !== local });
  if (facing) set({ localVersion: (state.localVersion || 0) + 1, facing });
}

/* ---------- Live events ---------- */

let started = false;

function ring(c) {
  if (onAnyCall()) return;
  attempt++;
  set({ phase: "incoming", call: c, note: "", sealedIn: null, sealedOut: null, connectedAt: null, remoteMic: true, remoteCam: true, facing: "user" });
  startTone("incoming");
  clearTimeout(ringTimer);
  ringTimer = setTimeout(() => state.phase === "incoming" && state.call?.id === c.id && cleanup(tr("Missed call")), RING_TIMEOUT + 5000);
}

/** Rings for a call that started before this tab was listening. */
function ringIfCalled() {
  return api("/calls/active")
    .then(({ call: c }) => c?.status === "ringing" && c.caller?.id !== me?.id && ring(c))
    .catch(() => {});
}

function onAccepted(c) {
  if (c.caller?.id === me.id && c.caller_client === clientId) {
    stopTone();
    clearTimeout(ringTimer);
    set({ call: c, phase: "connecting" });
    makePeer();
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
    if (!state.call || (ev.call?.id || ev.call_id) !== state.call.id) return;
    if (ev.event === "accepted") {
      onAccepted(ev.call);
    } else if (ev.event === "signal") {
      if (ev.to_client === clientId) onSignal(ev.data);
    } else if (ev.event === "ended") {
      if (state.phase === "idle" || state.phase === "ended") return;
      const words = ev.status === "declined" ? tr("Declined") : ev.status === "missed" ? (state.phase === "incoming" ? tr("Missed call") : tr("No answer")) : tr("Call ended");
      cleanup(words);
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
