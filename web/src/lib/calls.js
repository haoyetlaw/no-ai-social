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
import { api, getToken } from "./api";
import { live } from "./live";
import { chatKeys, open, seal } from "./e2ee";

/** This tab's id. Signaling is addressed to one tab, not every tab of a person. */
export const clientId = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64);

const RING_TIMEOUT = 45_000;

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

let me = null;
let pc = null;
let pendingIce = [];
let early = []; // signals that arrived before this tab's connection was ready
let iceServers = null;
let tone = null;
let restartTimer = null;
let ringTimer = null;

/* ---------- Sounds (made on the fly, no files) ---------- */

function startTone(kind) {
  stopTone();
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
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
    tone = { ctx, timer };
  } catch {
    tone = null;
  }
}

function stopTone() {
  if (!tone) return;
  clearInterval(tone.timer);
  tone.ctx.close().catch(() => {});
  tone = null;
}

/* ---------- Media ---------- */

async function getMedia(kind) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(location.protocol === "https:" || location.hostname === "localhost" ? "This browser can't make calls" : "Calls need the site to be opened over https");
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: kind === "video" ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" } : false,
    });
  } catch (e) {
    if (e.name === "NotAllowedError") throw new Error(kind === "video" ? "Allow camera and microphone access to call" : "Allow microphone access to call");
    if (e.name === "NotFoundError") throw new Error(kind === "video" ? "No camera or microphone found" : "No microphone found");
    throw new Error("Couldn't start your camera or microphone");
  }
}

async function loadIceServers() {
  if (iceServers && Date.now() < iceServers.until) return iceServers.list;
  const r = await api("/calls/ice-servers");
  iceServers = { list: r.ice_servers, until: Date.now() + (r.ttl - 600) * 1000 };
  return r.ice_servers;
}

/* ---------- Signaling ---------- */

const send = (data) =>
  state.call &&
  api(`/calls/${state.call.id}/signal`, { method: "POST", body: { client_id: clientId, data } }).catch(() => {});

const other = () => (state.call?.caller?.id === me?.id ? state.call?.callee : state.call?.caller);

/** Seals an offer or answer for the other person's devices when the chat is encrypted. */
async function sendDescription(desc) {
  const payload = { c: state.call.id, type: desc.type, sdp: desc.sdp };
  let sealed = null;
  try {
    sealed = await seal(me, state.call.conversation_id, payload);
  } catch {
    sealed = null;
  }
  if (sealed) set({ sealedOut: true });
  send(sealed ? { kind: "sealed", ...sealed } : { kind: "description", type: desc.type, sdp: desc.sdp });
}

async function readDescription(data) {
  if (data.kind === "description") {
    set({ sealedIn: false });
    return { type: data.type, sdp: data.sdp };
  }
  // The sender's key comes from the chat's key list, never from the message itself.
  const keys = await chatKeys(state.call.conversation_id);
  const from = keys.members.find((m) => m.user_id === other()?.id);
  const device = [...(from?.devices || []), ...(from?.past_devices || [])].find((d) => d.id === data.sender_device);
  if (!device) throw new Error("unknown device");
  const p = await open(me, state.call.conversation_id, { senderId: other().id, senderKey: device.public_key, envelopes: data.envelopes });
  if (p.c !== state.call.id) throw new Error("wrong call");
  set({ sealedIn: true });
  return { type: p.type, sdp: p.sdp };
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
      set({ phase: "connected", connectedAt: state.connectedAt || Date.now(), reconnecting: false });
    } else if (s === "disconnected" || s === "failed") {
      set({ reconnecting: true });
      // The caller tries a fresh connection; if nothing works in 20 s, the call ends.
      if (s === "failed" && isCaller()) pc.restartIce?.();
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => pc && pc.connectionState !== "connected" && hangUp("Connection lost"), 20_000);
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
  for (const d of early.splice(0)) onSignal(d);
  return pc;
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
    hangUp("The call couldn't be secured");
  }
}

/* ---------- Actions ---------- */

function cleanup(note) {
  stopTone();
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
  if (state.phase !== "idle" && state.phase !== "ended") throw new Error("You're already in a call");
  me = user;
  const peer = conv.members.find((m) => m.id !== user.id);
  set({ phase: "starting", call: { conversation_id: conv.id, kind, caller: user, callee: peer }, mic: true, cam: kind === "video", note: "", sealedIn: null, sealedOut: null, connectedAt: null, remoteMic: true, remoteCam: true });
  let stream;
  try {
    stream = await getMedia(kind);
  } catch (e) {
    set({ phase: "idle", call: null });
    throw e;
  }
  set({ localStream: stream });
  try {
    const call = await api(`/conversations/${conv.id}/calls`, { method: "POST", body: { kind, client_id: clientId } });
    set({ call, phase: "outgoing" });
    startTone("outgoing");
    ringTimer = setTimeout(() => state.phase === "outgoing" && hangUp("No answer"), RING_TIMEOUT + 5000);
  } catch (e) {
    cleanup();
    set({ call: null });
    throw e;
  }
}

export async function accept() {
  if (state.phase !== "incoming") return;
  stopTone();
  set({ phase: "connecting" });
  try {
    const stream = await getMedia(state.call.kind);
    set({ localStream: stream, mic: true, cam: state.call.kind === "video" });
    const call = await api(`/calls/${state.call.id}/accept`, { method: "POST", body: { client_id: clientId } });
    set({ call });
    await makePeer();
  } catch (e) {
    if (state.call) api(`/calls/${state.call.id}/decline`, { method: "POST" }).catch(() => {});
    cleanup(e.message || "Couldn't answer");
  }
}

export function decline() {
  if (!state.call) return;
  api(`/calls/${state.call.id}/decline`, { method: "POST" }).catch(() => {});
  cleanup();
  set({ call: null });
}

export function hangUp(note = "Call ended") {
  if (state.call?.id) api(`/calls/${state.call.id}/end`, { method: "POST" }).catch(() => {});
  cleanup(note);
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
  const track = state.localStream?.getVideoTracks()[0];
  if (!track) return;
  const facing = track.getSettings().facingMode === "environment" ? "user" : "environment";
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing } });
    const next = s.getVideoTracks()[0];
    next.enabled = state.cam;
    await pc?.getSenders().find((x) => x.track?.kind === "video")?.replaceTrack(next);
    state.localStream.removeTrack(track);
    track.stop();
    state.localStream.addTrack(next);
    set({ localVersion: (state.localVersion || 0) + 1 });
  } catch {
    /* only one camera */
  }
}

/* ---------- Live events ---------- */

let started = false;

/** Hooks calls up to the live connection. Call once when signed in. */
export function startCalls(user) {
  me = user;
  if (started) return () => {};
  started = true;
  const off = live.on((ev) => {
    if (ev.type !== "call") return;
    if (ev.event === "ring") {
      const c = ev.call;
      if (c.caller?.id === me.id) return;
      if (state.phase !== "idle" && state.phase !== "ended") return;
      set({ phase: "incoming", call: c, note: "", sealedIn: null, sealedOut: null, connectedAt: null, remoteMic: true, remoteCam: true });
      startTone("incoming");
      ringTimer = setTimeout(() => state.phase === "incoming" && state.call?.id === c.id && cleanup("Missed call"), RING_TIMEOUT + 5000);
      return;
    }
    if (!state.call || (ev.call?.id || ev.call_id) !== state.call.id) return;
    if (ev.event === "accepted") {
      const c = ev.call;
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
    } else if (ev.event === "signal") {
      if (ev.to_client === clientId) onSignal(ev.data);
    } else if (ev.event === "ended") {
      if (state.phase === "idle" || state.phase === "ended") return;
      const words = ev.status === "declined" ? "Declined" : ev.status === "missed" ? (state.phase === "incoming" ? "Missed call" : "No answer") : "Call ended";
      cleanup(words);
    }
  });
  // A tab that closes mid-call hangs up, so the other side isn't left waiting.
  const bye = () => {
    if (state.call?.id && ["outgoing", "connecting", "connected"].includes(state.phase)) {
      fetch(`/api/calls/${state.call.id}/end`, { method: "POST", keepalive: true, headers: { Authorization: `Bearer ${getToken()}` } }).catch(() => {});
    }
  };
  window.addEventListener("pagehide", bye);
  // A call that was ringing when this tab opened.
  api("/calls/active")
    .then((r) => {
      const c = r.call;
      if (c && c.status === "ringing" && c.caller?.id !== me.id && state.phase === "idle") {
        set({ phase: "incoming", call: c, note: "" });
        startTone("incoming");
      }
    })
    .catch(() => {});
  return () => {
    off();
    window.removeEventListener("pagehide", bye);
    started = false;
  };
}
