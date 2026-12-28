import { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar";
import { clock, Media, useTick } from "./CallScreen";
import CallSoundButton from "./CallSoundButton";
import Icon from "./Icon";
import { isHandheld, keepAwake } from "../lib/device";
import { toast } from "./PostCard";
import { announce } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { useHoldFocus } from "../lib/layers";
import { declineGroupCall, flipGroupCamera, joinGroupCall, leaveGroupCall, toggleGroupCam, toggleGroupMic, useGroupCall } from "../lib/groupCalls";
import { listOf, tr, trn } from "../lib/tr";

const names = (users) => {
  const all = users.map((u) => u.display_name || u.username);
  if (all.length <= 2) return listOf(all);
  return tr("{names} and {n} more", { names: all.slice(0, 2).join(", "), n: all.length - 2 });
};
const others = (call, me) => call.people.map((p) => p.user).filter((u) => u.id !== me.id);

/** "Ann and Bo are in a call", with a way in. Shown at the top of the group's chat. */
export function GroupCallBanner({ call, me, canJoin, onJoin }) {
  const here = useGroupCall((s) => (s.phase === "in" || s.phase === "joining") && s.call?.conversation_id === call.conversation_id);
  const elsewhere = !here && call.people.some((p) => p.user.id === me.id);
  const full = !elsewhere && call.people.length >= call.max_people;
  const who = others(call, me);
  return (
    <div className="group-call-banner" role="status">
      <span className="group-call-dot"><Icon name={call.kind === "video" ? "videoCam" : "phone"} size={18} /></span>
      <div className="grow">
        <div className="strong small">{call.kind === "video" ? tr("Video call going on") : tr("Voice call going on")}</div>
        <div className="muted tiny ellipsis">{here ? tr("You're in it") : elsewhere ? tr("You're in it on another device") : trn(who.length, "{names} is in it", "{names} are in it", { names: names(who) })}{full && !here ? `. ${tr("It's full")}` : ""}</div>
      </div>
      {!here && call.kind === "video" && <button type="button" className="btn small" disabled={!canJoin || full} onClick={() => onJoin("audio")}>{tr("Without camera")}</button>}
      {!here && <button type="button" className="btn primary small" disabled={!canJoin || full} onClick={() => onJoin(call.kind)}>{elsewhere ? tr("Move here") : tr("Join")}</button>}
    </div>
  );
}

function Ring({ call, me }) {
  const video = call.kind === "video";
  const box = useRef(null);
  useHoldFocus(box, true, { beside: true });
  const who = others(call, me);
  const starter = who.find((u) => u.id === call.started_by) || who[0];
  const answer = (camera) =>
    joinGroupCall(me, { id: call.conversation_id, title: call.title }, call.kind, { camera })
      .then((note) => note && toast(note))
      .catch((e) => toast(e.message));
  return (
    <div className="call-ring" ref={box} tabIndex={-1} role="alertdialog" aria-label={video ? tr("Group video call from {names}", { names: names(who) }) : tr("Group voice call from {names}", { names: names(who) })}>
      <div className="call-ring-who">
        <span className="call-pulse"><Avatar user={starter} size={56} /></span>
        <div className="grow ellipsis">
          <div className="strong ellipsis">{call.title || tr("Group call")}</div>
          <div className="muted small ellipsis">{names(who)} · {video ? tr("video call") : tr("voice call")}</div>
        </div>
      </div>
      <div className="call-ring-actions">
        <button type="button" className="call-btn end" onClick={declineGroupCall} aria-label={tr("Decline")} title={tr("Decline")}><Icon name="phoneOff" /></button>
        {video && <button type="button" className="call-btn plain" onClick={() => answer(false)} aria-label={tr("Join without camera")} title={tr("Join without camera")}><Icon name="videoOff" /></button>}
        <button type="button" className="call-btn answer" onClick={() => answer(video)} aria-label={tr("Join")} title={tr("Join")}><Icon name={video ? "videoCam" : "phone"} /></button>
      </div>
    </div>
  );
}

const STATUS = { connecting: tr("Connecting…"), reconnecting: tr("Reconnecting…"), failed: tr("Can't connect") };

function Tile({ user, you, stream, version, cam, mic, mirror, status, speaking, small }) {
  const showing = cam && stream && (you || status === "connected");
  return (
    <div className={`call-tile${speaking ? " speaking" : ""}`} data-user={user.username}>
      {showing ? <Media stream={stream} version={version} muted mirror={mirror} className="call-tile-video" /> : <Avatar user={user} size={small ? 40 : 88} />}
      <div className="call-tile-name">
        {!mic && <Icon name="micOff" size={14} label={tr("Muted")} />}
        <span className="ellipsis">{you ? tr("You") : user.display_name || user.username}</span>
        {STATUS[status] && <span className="call-tile-status">{STATUS[status]}</span>}
      </div>
    </div>
  );
}

/** The ringing card and the screen of a group call. Lives in the app shell, like CallScreen. */
export default function GroupCallScreen() {
  const s = useGroupCall();
  const { user: me } = useAuth();
  const [small, setSmall] = useState(false);
  useTick(s.phase === "in" && !!s.since);
  useEffect(() => {
    if (s.phase === "idle") setSmall(false);
  }, [s.phase]);
  const talking = ["joining", "in"].includes(s.phase);
  useEffect(() => (talking ? keepAwake() : undefined), [talking]);
  const box = useRef(null);
  const open = s.phase !== "idle" && !!s.call;
  useHoldFocus(box, open, { beside: small });
  const here = open && s.phase !== "ended" ? s.call.people.filter((p) => p.user.id !== me.id).map((p) => p.user.display_name || p.user.username).join(", ") : "";
  useEffect(() => announce(here && tr("In the call: {names}", { names: here })), [here]);
  const over = s.phase === "ended" ? s.note : "";
  useEffect(() => announce(over), [over]);
  if (s.phase === "idle" || !s.call) return s.ring ? <Ring call={s.ring} me={me} /> : null;

  const { call } = s;
  const live = s.phase !== "ended";
  const people = live ? call.people.filter((p) => p.user.id !== me.id) : [];
  const peers = people.map((p) => ({ ...p, ...s.peers[p.seq] }));
  const connected = peers.filter((p) => p.status === "connected");
  const sealed = connected.length > 0 && connected.every((p) => p.sealed);
  const status =
    !live ? s.note
    : s.phase === "joining" ? tr("Joining…")
    : s.since ? clock(Date.now() - s.since)
    : people.length ? tr("Connecting…")
    : call.ringing.length ? tr("Ringing…")
    : tr("Waiting for others to join");
  const act = (job) => () => job().catch((e) => toast(e.message));
  return (
    <div className={`call-screen group${small ? " small" : ""}`} ref={box} tabIndex={-1} role="dialog" aria-label={tr("Call in {title}", { title: call.title || tr("group") })}>
      {/* Sound plays on its own, so it goes on when a picture is hidden. */}
      {peers.map((p) => p.stream && <Media key={p.seq} stream={p.stream} version={p.version} audioOnly />)}
      <div className="group-call-head">
        <div className="call-name ellipsis">{call.title || (people.length ? names(people.map((p) => p.user)) : tr("Group call"))}</div>
        <div className="call-status">
          {status}
          {sealed && !small && <span className="group-call-seal" title={tr("The keys of every connection in this call were sealed with your devices' keys, so the server can't listen in.")}><Icon name="e2ee" size={13} /> {tr("End-to-end encrypted")}</span>}
          {connected.length > 0 && !sealed && !small && <span className="group-call-seal" title={tr("Audio and video are encrypted by WebRTC. For someone here the keys weren't sealed end to end, so this relies on the server being honest.")}><Icon name="lock" size={13} /> {tr("Encrypted")}</span>}
        </div>
      </div>
      {live && (
        <div className="call-grid" data-count={peers.length + 1}>
          {peers.map((p) => <Tile key={p.seq} {...p} status={p.status || "connecting"} speaking={s.speaking.includes(p.seq)} small={small} />)}
          <Tile user={me} you stream={s.localStream} version={s.localVersion} cam={s.cam} mic={s.mic} mirror={s.facing !== "environment"} small={small} />
        </div>
      )}
      {live && call.ringing.length > 0 && !small && <div className="group-call-ringing small">{tr("Ringing {ringing}", { ringing: names(call.ringing) })}</div>}
      {live && (
        <div className="call-controls">
          <button type="button" className={s.mic ? "call-btn" : "call-btn off"} onClick={act(toggleGroupMic)} aria-label={s.mic ? tr("Mute") : tr("Unmute")} title={s.mic ? tr("Mute") : tr("Unmute")}><Icon name={s.mic ? "mic" : "micOff"} /></button>
          <button type="button" className={s.cam ? "call-btn" : "call-btn off"} onClick={act(toggleGroupCam)} aria-label={s.cam ? tr("Turn camera off") : tr("Turn camera on")} title={s.cam ? tr("Camera off") : tr("Camera on")}><Icon name={s.cam ? "videoCam" : "videoOff"} /></button>
          {s.cam && isHandheld && <button type="button" className="call-btn" onClick={act(flipGroupCamera)} aria-label={tr("Switch camera")}><Icon name="flipCam" /></button>}
          {s.phase === "in" && <CallSoundButton video={call.kind === "video"} />}
          <button type="button" className="call-btn" onClick={() => setSmall(!small)} aria-label={small ? tr("Full screen") : tr("Shrink")} title={small ? tr("Full screen") : tr("Shrink")}><Icon name={small ? "expand" : "shrink"} /></button>
          <button type="button" className="call-btn end" onClick={() => leaveGroupCall()} aria-label={tr("Leave call")} title={tr("Leave call")}><Icon name="phoneOff" /></button>
        </div>
      )}
    </div>
  );
}
