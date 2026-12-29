import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { toast } from "../lib/toast";
import { signedIn } from "../lib/join";
import { followCache } from "../lib/cache";
import { tr } from "../lib/tr";
import { ask } from "./Dialogs";

/** Follow buttons about the same person can be on the page more than once. They hear of each other's news here. */
const listeners = new Set();

/** You blocked someone, which ended any follow between you. */
export function followEnded(username) {
  followCache.delete(username);
  listeners.forEach((hear) => hear(username, "none"));
}

/** Runs `fn(status)` whenever this person is followed or unfollowed from anywhere in the app. */
function useFollowNews(username, fn) {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    const hear = (who, status) => who === username && cb.current(status);
    listeners.add(hear);
    return () => void listeners.delete(hear);
  }, [username]);
}

/**
 * Follows, or unfollows when already following (or requested). Resolves to the new status, or null
 * when nothing changed. `early` hears what it's going to be, before the server has answered.
 */
export async function changeFollow({ username, is_private }, was, early) {
  if (!signedIn(tr("follow {name}", { name: username }))) return null;
  const on = was === "none";
  if (was === "accepted" && is_private && !(await ask(tr("Unfollow {name}?", { name: username }), { body: tr("Their account is private, so you'll have to ask again to see their posts."), confirm: tr("Unfollow"), danger: true }))) return null;
  early?.(on ? (is_private ? "pending" : "accepted") : "none");
  try {
    const { follow_status: status } = await api(`/users/${username}/follow`, { method: on ? "POST" : "DELETE" });
    const known = followCache.get(username);
    if (known) {
      const delta = (status === "accepted" ? 1 : 0) - (known.follow_status === "accepted" ? 1 : 0);
      followCache.set(username, { ...known, follow_status: status, followers_count: Math.max(0, (known.followers_count || 0) + delta) });
    }
    listeners.forEach((hear) => hear(username, status));
    return status;
  } catch (e) {
    toast(e.message);
    return null;
  }
}

/** For a button about someone in a list: [status, toggle, busy]. `toggle` resolves to the new status, or null. */
export function useFollowButton(user, start = "none") {
  const [status, setStatus] = useState(start);
  const [busy, setBusy] = useState(false);
  useFollowNews(user.username, setStatus);
  const toggle = async () => {
    setBusy(true);
    const next = await changeFollow(user, status);
    setBusy(false);
    return next;
  };
  return [status, toggle, busy];
}

/** What a follow button says. */
export const followLabel = (status, followsYou) =>
  status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : followsYou ? tr("Follow back") : tr("Follow");

// Follow state for an author, fetched once per session the first time it's needed.
export function useFollow(username, enabled) {
  const [status, setStatus] = useState(() => followCache.get(username)?.follow_status || null);
  const [profile, setProfile] = useState(() => followCache.get(username) || null);
  const show = () => {
    const known = followCache.get(username);
    setStatus(known?.follow_status || null);
    setProfile(known || null);
  };
  useEffect(() => {
    if (!enabled) return;
    if (followCache.has(username)) {
      setStatus(followCache.get(username).follow_status);
      setProfile(followCache.get(username));
      return;
    }
    let live = true;
    api(`/users/${username}`)
      .then((u) => {
        followCache.set(username, u);
        if (live) { setStatus(u.follow_status); setProfile(u); }
      })
      .catch(() => {});
    return () => { live = false; };
  }, [username, enabled]);
  useFollowNews(username, (now) => {
    show();
    setStatus(now);
  });
  const follow = async () => {
    const was = status || "none";
    if (!(await changeFollow({ username, is_private: profile?.is_private }, was, setStatus))) setStatus(was);
  };
  return [status, follow, profile];
}
