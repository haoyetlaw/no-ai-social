import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { accept, decline, hangUp, useCall } from "../lib/calls";
import { startTone, stopTone } from "../lib/callMedia";
import { declineGroupCall, joinGroupCall, leaveGroupCall, useGroupCall } from "../lib/groupCalls";
import { live } from "../lib/live";
import { callIsOver, keepCallGoing, notifyFromLive, onPhoneButtons, ringPhone, stopPhoneRing, syncStandby } from "../lib/phone";
import { toast } from "../lib/toast";
import { tr } from "../lib/tr";

/** How long an answer from the lock screen waits for the page to find the call. */
const FIND_CALL = 15_000;

function useHidden() {
  const [hidden, setHidden] = useState(document.hidden);
  useEffect(() => {
    const look = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  return hidden;
}

/** The call's signals come over the live connection, so it has to be up before we pick up. */
async function connected() {
  for (let i = 0; i < 100 && live.ws?.readyState !== WebSocket.OPEN; i++) await new Promise((r) => setTimeout(r, 100));
}

/**
 * Connects both kinds of calls to the phone, in the Android app: rings when the app isn't on
 * screen, keeps the microphone on when it leaves the screen, and handles the buttons on the
 * lock screen and in notifications.
 */
export default function PhoneCalls({ navigate }) {
  const { user } = useAuth();
  const c = useCall();
  const g = useGroupCall();
  const hidden = useHidden();

  const ringing =
    c.phase === "incoming"
      ? { id: c.call.id, conversation: c.call.conversation_id, name: `@${c.call.caller?.username || "someone"}`, video: c.call.kind === "video", group: false }
      : g.ring
        ? { id: g.ring.id, conversation: g.ring.conversation_id, name: g.ring.title || tr("Group call"), video: g.ring.kind === "video", group: true }
        : null;

  const now = useRef({});
  now.current = { user, ringing, group: g.ring, inCall: c.phase, inGroup: g.phase, navigate };

  /* Ring on the phone while hidden, in the page while not. */
  const ringId = ringing?.id;
  useEffect(() => {
    if (!ringId || !hidden) return;
    let over = false;
    let onPhone = false;
    ringPhone(now.current.ringing).then((shown) => {
      onPhone = shown;
      if (shown && !over) stopTone();
    });
    return () => {
      over = true;
      stopPhoneRing(ringId);
      // Back in the app and still ringing.
      if (onPhone && now.current.ringing?.id === ringId) startTone("incoming");
    };
  }, [ringId, hidden]);

  /* Answer, Decline and Hang up outside the page. */
  const pending = useRef(null);
  const answer = useCallback(async () => {
    const { ringing: r, group, user: me } = now.current;
    if (!r || pending.current?.id !== r.id) return;
    pending.current = null;
    await connected();
    if (now.current.ringing?.id !== r.id) return;
    if (!r.group) return accept();
    joinGroupCall(me, { id: group.conversation_id, title: group.title }, group.kind)
      .then((note) => note && toast(note))
      .catch((e) => toast(e.message));
  }, []);
  useEffect(() => {
    if (ringId) answer();
  }, [ringId, answer]);

  useEffect(
    () =>
      onPhoneButtons({
        open: (path) => now.current.navigate(path),
        on: ({ action, id, group }) => {
          const { ringing: r, inCall, inGroup } = now.current;
          if (action === "hangup") {
            if (inGroup === "in" || inGroup === "joining") leaveGroupCall(tr("Call ended"));
            else if (inCall !== "idle" && inCall !== "ended") hangUp();
          } else if (action === "decline") {
            if (r?.id !== id) api(group ? `/group-calls/${id}/decline` : `/calls/${id}/decline`, { method: "POST" }).catch(() => {});
            else if (r.group) declineGroupCall();
            else decline();
          } else if (action === "answer") {
            const mine = { id };
            pending.current = mine;
            answer();
            setTimeout(() => {
              if (pending.current !== mine) return;
              pending.current = null;
              toast(tr("That call already ended"));
            }, FIND_CALL);
          }
        },
      }),
    [answer]
  );

  /* Keep the microphone while in a call. It can only be asked for while the app is on screen. */
  const inOne = !!c.localStream && ["outgoing", "connecting", "connected"].includes(c.phase);
  const inGroup = g.phase === "in" && !!g.localStream;
  const talking = inOne || inGroup;
  const other = c.call && (c.call.caller?.id === user?.id ? c.call.callee : c.call.caller);
  const name = inOne ? `@${other?.username || "someone"}` : g.call?.title || tr("Group call");
  const video = inOne ? c.call.kind === "video" : !!g.cam;
  useEffect(() => {
    if (talking && !hidden) keepCallGoing({ name, video });
  }, [talking, hidden, name, video]);
  useEffect(() => {
    if (!talking) return;
    return () => void callIsOver();
  }, [talking]);

  /* Staying connected without Firebase. */
  const signedIn = !!user;
  useEffect(() => {
    if (!hidden) syncStandby(signedIn);
  }, [signedIn, hidden]);
  useEffect(() => (signedIn ? live.on((ev) => notifyFromLive(ev, now.current.user)) : undefined), [signedIn]);

  return null;
}
