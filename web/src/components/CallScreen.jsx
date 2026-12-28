import { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar";
import CallSoundButton from "./CallSoundButton";
import Icon from "./Icon";
import { isHandheld, keepAwake } from "../lib/device";
import { announce } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { useHoldFocus } from "../lib/layers";
import { accept, decline, flipCamera, hangUp, toggleCam, toggleMic, useCall } from "../lib/calls";
import { toast } from "../lib/toast";
import { tr } from "../lib/tr";

export function Media({ stream, version, muted, mirror, className, audioOnly }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (el && el.srcObject !== stream) el.srcObject = stream || null;
    el?.play?.().catch(() => {});
  }, [stream, version]);
  if (audioOnly) return <audio ref={ref} autoPlay />;
  return <video ref={ref} autoPlay playsInline muted={muted} className={`${className}${mirror ? " mirror" : ""}`} />;
}

export const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
};

export function useTick(on) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setN((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
}

/** The ringing card and the in-call screen. Lives in the app shell so calls follow you around. */
export default function CallScreen() {
  const c = useCall();
  const { user: me } = useAuth();
  const [small, setSmall] = useState(false);
  useTick(c.phase === "connected");
  useEffect(() => {
    if (c.phase === "idle") setSmall(false);
  }, [c.phase]);
  // A phone that locks itself ends the call.
  const talking = !["idle", "incoming", "ended"].includes(c.phase);
  useEffect(() => (talking ? keepAwake() : undefined), [talking]);
  const box = useRef(null);
  const ringing = c.phase === "incoming";
  const open = c.phase !== "idle" && !!c.call;
  // The keyboard goes to the card itself and not to Answer, so someone typing doesn't pick up by accident.
  useHoldFocus(box, open && ringing, { beside: true });
  useHoldFocus(box, open && !ringing, { beside: small });
  const said = c.phase === "ended" ? c.note : c.phase === "connected" ? (c.reconnecting ? tr("Reconnecting") : tr("Connected")) : { outgoing: tr("Ringing"), connecting: tr("Connecting") }[c.phase];
  useEffect(() => announce(said), [said]);
  const theyMuted = c.phase === "connected" && c.remoteMic === false;
  const wasMuted = useRef(false);
  useEffect(() => {
    if (theyMuted !== wasMuted.current && c.phase === "connected") announce(theyMuted ? tr("They muted their microphone") : tr("They turned their microphone on"));
    wasMuted.current = theyMuted;
  }, [theyMuted, c.phase]);
  if (c.phase === "idle" || !c.call) return null;
  const call = c.call;
  const video = call.kind === "video";
  const peer = call.caller?.id === me.id ? call.callee : call.caller;
  const name = peer?.display_name || peer?.username || tr("Someone");

  if (c.phase === "incoming") {
    return (
      <div className="call-ring" key="ring" ref={box} tabIndex={-1} role="alertdialog" aria-label={video ? tr("Video call from {name}", { name }) : tr("Voice call from {name}", { name })}>
        <div className="call-ring-who">
          <span className="call-pulse"><Avatar user={peer} size={56} /></span>
          <div className="grow">
            <div className="strong ellipsis">{name}</div>
            <div className="muted small row-inline"><Icon name={video ? "videoCam" : "phone"} size={14} /> {video ? tr("Incoming video call") : tr("Incoming voice call")}</div>
          </div>
        </div>
        <div className="call-ring-actions">
          <button type="button" className="call-btn end" onClick={decline} aria-label={tr("Decline")}><Icon name="phoneOff" /></button>
          <button type="button" className="call-btn answer" onClick={accept} aria-label={tr("Answer")}><Icon name={video ? "videoCam" : "phone"} /></button>
        </div>
      </div>
    );
  }

  const status =
    c.phase === "ended" ? c.note
    : c.phase === "starting" ? tr("Starting…")
    : c.phase === "outgoing" ? tr("Ringing…")
    : c.phase === "connecting" ? tr("Connecting…")
    : c.reconnecting ? tr("Reconnecting…")
    : clock(Date.now() - (c.connectedAt || Date.now()));
  const sealed = c.sealedIn && c.sealedOut;
  const showRemoteVideo = video && c.phase === "connected" && c.remoteCam !== false;
  const live = c.phase !== "ended";
  const act = (job) => () => job().catch((e) => toast(e.message));

  return (
    <div className={`call-screen${small ? " small" : ""}${video ? " is-video" : ""}`} key="call" ref={box} tabIndex={-1} role="dialog" aria-label={tr("Call with {name}", { name })}>
      {c.remoteStream && (video ? <Media stream={c.remoteStream} version={c.remoteVersion} className={showRemoteVideo ? "call-remote" : "call-remote hidden"} /> : <Media stream={c.remoteStream} version={c.remoteVersion} audioOnly />)}
      {!showRemoteVideo && (
        <div className="call-center">
          <span className={c.phase === "outgoing" ? "call-pulse" : ""}><Avatar user={peer} size={small ? 56 : 112} /></span>
          <div className="call-name">{name}</div>
          <div className="call-status">{status}{c.phase === "connected" && c.remoteMic === false && ` · ${tr("muted")}`}</div>
        </div>
      )}
      {showRemoteVideo && (
        <div className="call-top">
          <span className="call-name">{name}</span>
          <span className="call-status">{status}{c.remoteMic === false && ` · ${tr("muted")}`}</span>
        </div>
      )}
      {video && c.localStream && live && (
        <Media stream={c.localStream} version={c.localVersion} muted mirror={c.facing !== "environment"} className={c.cam ? "call-self" : "call-self off"} />
      )}
      {c.phase === "connected" && (
        <div className="call-seal" title={sealed ? tr("The call's encryption keys were sealed with both of your devices' keys, so the server can't listen in.") : tr("Audio and video are encrypted between your devices by WebRTC. The keys weren't sealed end to end, so this relies on the server being honest.")}>
          <Icon name={sealed ? "e2ee" : "lock"} size={13} /> {sealed ? tr("End-to-end encrypted") : tr("Encrypted")}
        </div>
      )}
      {live && (
        <div className="call-controls">
          <button type="button" className={c.mic ? "call-btn" : "call-btn off"} onClick={act(toggleMic)} aria-label={c.mic ? tr("Mute") : tr("Unmute")} title={c.mic ? tr("Mute") : tr("Unmute")}><Icon name={c.mic ? "mic" : "micOff"} /></button>
          {video && <button type="button" className={c.cam ? "call-btn" : "call-btn off"} onClick={act(toggleCam)} aria-label={c.cam ? tr("Turn camera off") : tr("Turn camera on")} title={c.cam ? tr("Camera off") : tr("Camera on")}><Icon name={c.cam ? "videoCam" : "videoOff"} /></button>}
          {video && isHandheld && <button type="button" className="call-btn" onClick={act(flipCamera)} aria-label={tr("Switch camera")}><Icon name="flipCam" /></button>}
          {c.localStream && <CallSoundButton video={video} />}
          <button type="button" className="call-btn desktop-only" onClick={() => setSmall(!small)} aria-label={small ? tr("Full screen") : tr("Shrink")} title={small ? tr("Full screen") : tr("Shrink")}><Icon name={small ? "expand" : "shrink"} /></button>
          <button type="button" className="call-btn end" onClick={() => hangUp()} aria-label={tr("End call")} title={tr("End call")}><Icon name="phoneOff" /></button>
        </div>
      )}
    </div>
  );
}
