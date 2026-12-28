/**
 * Voice and video calls in groups.
 *
 * Everyone connects to everyone else directly, so no server handles the sound or picture. The
 * API holds who is in the call and sends the whole list on every change (an "update" with a
 * rising `rev`). This file makes the connections match the newest list, whatever got lost on
 * the way: `apply` is the only place where people come and go.
 *
 * Each join gets a number (`seq`). Of two people, the one who came later sets the connection up
 * and repairs it, so both sides never try at once. Signals carry both numbers, which keeps
 * leftovers of an earlier join out.
 */
import { useSyncExternalStore } from "react";
import { api } from "./api";
import { onForget } from "./cache";
import { onSignOut } from "./goodbye";
import { getCallMedia, getMedia, giveTracks, insist, lastWords, loadIceServers, onAnyCall, registerLine, startTone, stopTone, switchCamera, unwrapDescription, watchDevices, wrapDescription } from "./callMedia";
import { forgetAllKeys } from "./e2ee";
import { clientId, live } from "./live";
import { tr } from "./tr";

const CHECK_IN = 30_000;
const CHECK_IN_LOST = 2500; // without a live connection
const RETRY = 10_000; // how long a connection gets before it's tried again
const GIVE_UP = 45_000; // after this, say that it doesn't work (and keep trying)
const ALONE = 3 * 60_000; // nobody else in the call for this long: hang up
const RING = 50_000;

/**
 * phase: "idle", "joining", "in" or "ended". `call` is the one you're in, `ring` one that's
 * ringing, `chats` every call we know of by chat id. `peers` has the connection to each other
 * person by their seq: { stream, version, status, sealed }.
 */
let state = { phase: "idle", call: null, ring: null, chats: {}, peers: {}, speaking: [] };
const listeners = new Set();
function set(patch) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}
/** The whole state, or the part `select` picks (so typing in a chat doesn't redraw for a call). */
export function useGroupCall(select = (s) => s) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => select(state)
  );
}
const busy = () => state.phase === "joining" || state.phase === "in";
registerLine(busy);

let me = null;
let mine = null; // my seq
let local = null; // MediaStream with my microphone, and my camera while it's on
let attempt = 0; // changes when a call starts or ends, so slow steps notice they're too late
let links = new Map(); // seq -> connection
let early = []; // signals from people the list doesn't have yet
let timers = [];
let aloneSince = 0;
let rejoined = 0;

/* ---------- One connection ---------- */

const showPeer = (seq, patch) => state.peers[seq] && set({ peers: { ...state.peers, [seq]: { ...state.peers[seq], ...patch } } });

async function post(l, data, tries = 4) {
  const path = `/group-calls/${state.call.id}/signal`;
  const body = { client_id: clientId, to: l.client, data: { ...data, f: mine, t: l.seq } };
  for (let i = 0; i < tries && links.get(l.seq) === l; i++) {
    try {
      return await api(path, { method: "POST", body });
    } catch (e) {
      if (e.status && e.status !== 429 && e.status < 500) return; // they left
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
    }
  }
}

function connect(person, servers) {
  const pc = new RTCPeerConnection({ iceServers: servers });
  const l = { seq: person.seq, client: person.client_id, user: person.user.id, pc, leads: mine > person.seq, n: 0, ready: 0, ice: [], out: [], since: Date.now(), tried: 0, queue: Promise.resolve() };
  links.set(l.seq, l);
  const stream = new MediaStream();
  set({ peers: { ...state.peers, [l.seq]: { stream, version: 0, status: "connecting", sealed: null } } });
  pc.ontrack = (e) => {
    stream.addTrack(e.track);
    showPeer(l.seq, { version: (state.peers[l.seq]?.version || 0) + 1 });
  };
  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    l.out.push(e.candidate.toJSON());
    // A few at a time: a call with several people would send dozens of requests at once.
    l.flush ||= setTimeout(() => {
      l.flush = null;
      post(l, { kind: "ice", n: l.n, list: l.out.splice(0) });
    }, 120);
  };
  pc.onconnectionstatechange = () => {
    if (links.get(l.seq) !== l) return;
    if (pc.connectionState === "connected") {
      l.since = 0;
      l.tried = 0;
      showPeer(l.seq, { status: "connected" });
      if (!state.since) set({ since: Date.now() });
      tune();
    } else if (["disconnected", "failed"].includes(pc.connectionState)) {
      l.since ||= Date.now();
      showPeer(l.seq, { status: "reconnecting" });
      if (pc.connectionState === "failed") l.tried = 0; // no use waiting
    }
  };
  if (l.leads) {
    // Room for sound and picture from the start, so turning a camera on later needs no new setup.
    pc.addTransceiver("audio", { direction: "sendrecv" });
    pc.addTransceiver("video", { direction: "sendrecv" });
    offer(l);
  }
  return l;
}

const later = (l, job) => (l.queue = l.queue.then(() => links.get(l.seq) === l && job()).catch(() => {}));

const describe = async (l) => {
  const d = l.pc.localDescription;
  const { sealed, data } = await wrapDescription(me, state.call.conversation_id, l.user, { c: state.call.id, f: mine, t: l.seq, n: l.n, type: d.type, sdp: d.sdp });
  l.sealedOut = sealed;
  await post(l, data);
};

/** The first offer, and later ones that look for a new way through. */
function offer(l) {
  l.tried = Date.now();
  return later(l, async () => {
    l.n++;
    await giveTracks(l.pc, local);
    await l.pc.setLocalDescription(await l.pc.createOffer({ iceRestart: l.n > 1 }));
    await describe(l);
  });
}

function receive(l, data) {
  later(l, async () => {
    if (data.kind === "ice") {
      if (data.n === l.ready) for (const c of data.list) await l.pc.addIceCandidate(c).catch(() => {});
      else if (data.n > l.ready) l.ice.push(data);
      return;
    }
    if (data.kind !== "sealed" && data.kind !== "description") return;
    const { sealed, payload: p } = await unwrapDescription(me, state.call.conversation_id, l.user, data);
    // A connection that was sealed stays sealed, and a sealed offer only counts where it was meant.
    if (!sealed && l.sealedIn) return;
    if (p.c !== state.call.id || p.f !== l.seq || p.t !== mine) return;
    if (p.type !== (l.leads ? "answer" : "offer")) return;
    if (l.leads ? p.n !== l.n || l.pc.signalingState !== "have-local-offer" : p.n <= l.ready) return;
    await l.pc.setRemoteDescription({ type: p.type, sdp: p.sdp });
    l.sealedIn = sealed;
    l.ready = p.n;
    if (!l.leads) {
      l.n = p.n;
      await giveTracks(l.pc, local);
      await l.pc.setLocalDescription();
      await describe(l);
    }
    showPeer(l.seq, { sealed: l.sealedIn && l.sealedOut !== false });
    for (const d of l.ice.splice(0)) {
      if (d.n === l.ready) for (const c of d.list) await l.pc.addIceCandidate(c).catch(() => {});
      else if (d.n > l.ready) l.ice.push(d);
    }
  });
}

function onSignal(ev) {
  const d = ev.data || {};
  if (state.phase === "in" && d.t !== mine) return;
  const l = links.get(d.f);
  // Only from the tab and the person the list names for that number.
  if (l) return void (l.user === ev.from && l.client === ev.from_client && receive(l, d));
  if (busy() && early.length < 500) early.push(ev);
}

function drop(l) {
  links.delete(l.seq);
  clearTimeout(l.flush);
  l.pc.onconnectionstatechange = l.pc.onicecandidate = l.pc.ontrack = null;
  l.pc.close();
  const peers = { ...state.peers };
  delete peers[l.seq];
  set({ peers });
}

/** Everyone gets their own copy of my picture, so it gets smaller as more people join. */
function tune() {
  const [scale, rate] = links.size <= 1 ? [1, 1_500_000] : links.size === 2 ? [1.5, 700_000] : [2, 350_000];
  for (const l of links.values()) {
    const sender = l.pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender;
    const params = sender?.getParameters();
    if (!params?.encodings?.length) continue;
    params.encodings[0].scaleResolutionDownBy = scale;
    params.encodings[0].maxBitrate = rate;
    sender.setParameters(params).catch(() => {});
  }
}

/* ---------- Keeping up with who's in the call ---------- */

/** Takes in a call as the server sees it. Older news than we have is ignored. */
function learn(call) {
  const known = state.chats[call.conversation_id];
  if (known && (known.id === call.id ? known.rev >= call.rev : known.created_at > call.created_at)) return;
  set({ chats: { ...state.chats, [call.conversation_id]: call } });
  ringFor(call);
  if (state.call?.id === call.id) apply(call);
}

function ringFor(call) {
  const forMe = !call.ended_at && call.ringing.some((u) => u.id === me?.id);
  if (forMe && !state.ring && !onAnyCall()) {
    set({ ring: call });
    startTone("incoming");
    // The server stops the ringing too. This is for when its message doesn't reach us.
    setTimeout(() => state.ring?.id === call.id && stopRing(), RING);
  } else if (state.ring?.id === call.id) {
    if (forMe) set({ ring: call });
    else stopRing();
  }
}

function stopRing() {
  if (!state.ring) return;
  set({ ring: null });
  if (!busy()) stopTone();
}

async function apply(call) {
  if (state.phase !== "in") return;
  if (call.ended_at) return cleanup(tr("Call ended"));
  const self = call.people.find((p) => p.user.id === me.id);
  if (self?.client_id !== clientId) {
    if (self) return cleanup(tr("You joined on another device"));
    return rejoin();
  }
  mine = self.seq;
  set({ call });
  const now = attempt;
  const servers = await loadIceServers().catch(() => []);
  if (now !== attempt || state.call !== call) return; // newer news arrived, which does this too
  const here = new Set(call.people.map((p) => p.seq));
  for (const l of [...links.values()]) if (!here.has(l.seq)) drop(l);
  for (const p of call.people) if (p.seq !== mine && !links.has(p.seq)) connect(p, servers);
  const waiting = early;
  early = [];
  waiting.forEach(onSignal);
  tune();
  const alone = call.people.length === 1;
  aloneSince = alone ? aloneSince || Date.now() : 0;
  if (alone && call.ringing.length) {
    if (!state.dialing) startTone("outgoing");
    set({ dialing: true });
  } else if (state.dialing) {
    stopTone();
    set({ dialing: false });
  }
}

/** The server thinks we left, such as after a laptop slept. */
async function rejoin() {
  if (Date.now() - rejoined < 15_000) return cleanup(tr("Connection lost"));
  rejoined = Date.now();
  const now = attempt;
  const conv = state.call.conversation_id;
  const kind = state.call.kind;
  [...links.values()].forEach(drop);
  try {
    const call = await insist(`/conversations/${conv}/group-call`, { kind, client_id: clientId, mic: state.mic, cam: state.cam }, () => now === attempt);
    // Hung up meanwhile: the server just put us back in.
    if (now !== attempt) return void (state.call?.id !== call?.id && insist(`/group-calls/${call.id}/leave`, { client_id: clientId }).catch(() => {}));
    set({ call });
    learn(call);
    apply(state.chats[conv]);
  } catch (e) {
    if (now === attempt) cleanup(e.status === 404 ? tr("You're no longer in this group") : tr("Connection lost"));
  }
}

/** Runs while in a call: repairs connections, and hangs up when nobody else comes. */
function tick() {
  for (const l of links.values()) {
    if (!l.since) continue;
    const waited = Date.now() - l.since;
    if (waited > GIVE_UP && state.peers[l.seq]?.status !== "failed") showPeer(l.seq, { status: "failed" });
    if (l.leads && Date.now() - l.tried > (waited > GIVE_UP ? 3 * RETRY : RETRY)) offer(l);
  }
  if (aloneSince && Date.now() - aloneSince > ALONE) leaveGroupCall(state.since ? tr("Everyone else left") : tr("Nobody joined"));
}

const heard = new Map(); // seq -> when they last made a sound
function listen() {
  const now = Date.now();
  for (const l of links.values()) {
    const audio = l.pc.getReceivers().find((r) => r.track.kind === "audio");
    const level = audio?.getSynchronizationSources?.()[0]?.audioLevel || 0;
    if (level > 0.02) heard.set(l.seq, now);
  }
  const speaking = [...links.keys()].filter((seq) => now - (heard.get(seq) || 0) < 700);
  if (speaking.join() !== state.speaking.join()) set({ speaking });
}

async function checkIn() {
  const id = state.call?.id;
  const r = await api(`/group-calls/${id}/alive`, { method: "POST", body: { client_id: clientId } }).catch(() => null);
  if (r && !r.in_call && state.phase === "in" && state.call.id === id) catchUp();
}

let lost = null;
/**
 * When a tab's live connection drops, the server takes the tab for closed, and out of the call,
 * unless it hears from it within seconds. Not once but until the connection is back: the server
 * may notice the drop later than we do.
 */
function connectionLost() {
  if (state.phase !== "in" || lost) return;
  checkIn();
  lost = setInterval(checkIn, CHECK_IN_LOST);
}
function connectionBack() {
  clearInterval(lost);
  lost = null;
  if (state.phase === "in") checkIn();
}

let again = null;
/** After a dropped live connection we may have missed anything: ask for the current state. */
async function catchUp() {
  clearTimeout(again);
  const retry = () => (again = setTimeout(catchUp, 3000));
  const conv = state.call?.conversation_id;
  if (state.phase === "in" && conv) {
    const id = state.call.id;
    const r = await api(`/conversations/${conv}/group-call`).catch((e) => (e.status === 404 ? { call: null } : null));
    if (!r) return retry();
    if ( state.call?.id !== id || state.phase !== "in") return;
    if (r.call?.id !== id) return cleanup(tr("Call ended"));
    learn(r.call);
    apply(state.chats[conv]);
    for (const l of links.values()) if (l.leads && l.since) offer(l);
    return;
  }
  let r;
  try {
    r = await api("/group-calls/active");
  } catch (e) {
    return e.status === 401 ? undefined : retry();
  }
  r.calls.forEach(learn);
  if (state.ring && !r.calls.some((c) => c.id === state.ring.id)) stopRing();
}

/** Looks up whether a call is going on in a chat that was just opened. */
export async function checkChat(convId) {
  const r = await api(`/conversations/${convId}/group-call`).catch(() => null);
  if (!r) return;
  if (r.call) learn(r.call);
  else if (state.chats[convId] && state.call?.conversation_id !== convId) {
    const chats = { ...state.chats };
    delete chats[convId];
    set({ chats });
  }
}

/* ---------- Actions ---------- */

function cleanup(note) {
  attempt++;
  stopTone();
  timers.forEach(clearInterval);
  timers = [];
  clearInterval(lost);
  lost = null;
  [...links.values()].forEach(drop);
  links = new Map();
  early = [];
  heard.clear();
  aloneSince = 0;
  local?.getTracks().forEach((t) => t.stop());
  local = null;
  mine = null;
  set({ phase: note ? "ended" : "idle", note: note || "", call: note ? state.call : null, localStream: null, peers: {}, speaking: [], dialing: false, since: null });
  const now = attempt;
  if (note) setTimeout(() => now === attempt && set({ phase: "idle", call: null, note: "" }), 2500);
}

/**
 * Joins the group's call, or starts one of this `kind`. Throws with a readable message.
 * Resolves to a note when it worked but not as asked, such as without a camera.
 */
export async function joinGroupCall(user, conv, kind, { camera = kind === "video" } = {}) {
  if (onAnyCall()) throw new Error(tr("You're already in a call"));
  me = user;
  const now = ++attempt;
  const over = () => now !== attempt;
  if (state.ring?.conversation_id === conv.id) stopRing();
  set({ phase: "joining", call: { conversation_id: conv.id, title: conv.title, kind, people: [], ringing: [] }, mic: true, cam: camera, note: "", peers: {}, facing: "user", since: null });
  try {
    const { stream, note } = await getCallMedia(camera, over);
    if (over()) return void stream.getTracks().forEach((t) => t.stop());
    local = stream;
    watch();
    set({ localStream: stream, cam: stream.getVideoTracks().length > 0 });
    const call = await api(`/conversations/${conv.id}/group-call`, { method: "POST", body: { kind, client_id: clientId, mic: state.mic, cam: state.cam } });
    if (over()) return void api(`/group-calls/${call.id}/leave`, { method: "POST", body: { client_id: clientId } }).catch(() => {});
    set({ phase: "in", call });
    // 210 ms, so that a sound repeating twice a second can't always fall between two looks.
    timers = [setInterval(checkIn, CHECK_IN), setInterval(tick, 1000), setInterval(listen, 210)];
    learn(call);
    await apply(state.chats[conv.id]);
    return note;
  } catch (e) {
    if (over()) return;
    cleanup();
    throw e;
  }
}

export function declineGroupCall() {
  const id = state.ring?.id;
  stopRing();
  if (id) api(`/group-calls/${id}/decline`, { method: "POST" }).catch(() => {});
}

export function leaveGroupCall(note) {
  const told = state.call?.id && api(`/group-calls/${state.call.id}/leave`, { method: "POST", body: { client_id: clientId } }).catch(() => {});
  cleanup(note);
  return told;
}

const tellState = () => state.phase === "in" && api(`/group-calls/${state.call.id}/state`, { method: "POST", body: { client_id: clientId, mic: state.mic, cam: state.cam } }).catch(() => {});

const giveAll = () => links.forEach((l) => later(l, () => giveTracks(l.pc, local)));

/** Keeps going when a microphone or camera is unplugged. */
function watch() {
  const stream = local;
  watchDevices(stream, {
    mic: () => state.mic,
    give: giveAll,
    lost: (kind) => {
      set({ [kind === "audio" ? "mic" : "cam"]: false, localVersion: (state.localVersion || 0) + 1 });
      tellState();
    },
    isOver: () => local !== stream,
  });
}

let switching = false;
/** Mutes or unmutes. When the microphone was unplugged, unmuting looks for one. */
export async function toggleGroupMic() {
  if (switching) return;
  const on = !state.mic;
  if (on && local && !local.getAudioTracks().length) {
    switching = true;
    const stream = local;
    try {
      const s = await getMedia({});
      if (local !== stream || stream.getAudioTracks().length) return s.getTracks().forEach((t) => t.stop());
      stream.addTrack(s.getAudioTracks()[0]);
      watch();
      giveAll();
    } finally {
      switching = false;
    }
  }
  local?.getAudioTracks().forEach((t) => (t.enabled = on));
  set({ mic: on });
  tellState();
}

/** Turns the camera itself on or off, not only the picture. Works in voice calls too. */
export async function toggleGroupCam() {
  if (switching || !local) return;
  switching = true;
  const stream = local;
  try {
    if (state.cam) {
      stream.getVideoTracks().forEach((t) => (t.stop(), stream.removeTrack(t)));
    } else {
      const s = await getMedia({ audio: false, video: true });
      if (local !== stream) return s.getTracks().forEach((t) => t.stop());
      stream.addTrack(s.getVideoTracks()[0]);
      watch();
    }
    set({ cam: stream.getVideoTracks().length > 0, facing: "user", localVersion: (state.localVersion || 0) + 1 });
    giveAll();
    tune();
    tellState();
  } finally {
    switching = false;
  }
}

export async function flipGroupCamera() {
  if (switching) return;
  switching = true;
  const stream = local;
  try {
    const give = (track) => Promise.all([...links.values()].map((l) => l.pc.getTransceivers().find((t) => t.receiver.track.kind === "video")?.sender.replaceTrack(track)));
    const facing = await switchCamera(stream, { on: true, give, isOver: () => local !== stream });
    if (local === stream) watch();
    if (local === stream) set({ facing: facing || state.facing, cam: stream.getVideoTracks().length > 0, localVersion: (state.localVersion || 0) + 1 });
  } finally {
    switching = false;
  }
}

/* ---------- Live events ---------- */

/** Hooks group calls up to the live connection. Call once when signed in. */
export function startGroupCalls(user) {
  me = user;
  const off = live.on((ev) => {
    if (ev.type === "lost") return connectionLost();
    if (ev.type === "reconnected") {
      forgetAllKeys(); // someone may have got a new device meanwhile
      connectionBack();
      return void catchUp();
    }
    // Someone has a new device: they may be calling from it.
    if (ev.type === "keys") return forgetAllKeys();
    if (ev.type !== "group_call") return;
    if (ev.event === "update") learn(ev.call);
    else if (ev.event === "signal" && ev.to_client === clientId && (state.phase === "joining" || ev.call_id === state.call?.id)) onSignal(ev);
    else if (ev.event === "still_there" && ev.to_client === clientId) state.phase === "in" && state.call.id === ev.call_id && checkIn();
    else if (ev.event === "removed") {
      if (state.ring?.id === ev.call_id) stopRing();
      if (state.phase === "in" && state.call.id === ev.call_id) cleanup(ev.reason === "account" ? tr("You can't be in calls right now") : tr("You're no longer in this group"));
    }
  });
  const bye = () => state.phase === "in" && lastWords(`/group-calls/${state.call.id}/leave`, { client_id: clientId });
  window.addEventListener("pagehide", bye);
  // Something may have been ringing when this tab opened.
  catchUp();
  return () => {
    off();
    clearTimeout(again);
    window.removeEventListener("pagehide", bye);
  };
}

// Signing out ends the call and forgets what we knew about others.
onSignOut(() => busy() && leaveGroupCall());
onForget(() => {
  if (busy()) leaveGroupCall();
  stopRing();
  set({ chats: {} });
});
