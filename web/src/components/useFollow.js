import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { toast } from "./PostCard";
import { signedIn } from "../lib/join";
import { followCache } from "../lib/cache";
import { tr } from "../lib/tr";

// Follow state for an author, fetched once per session the first time it's needed.
export function useFollow(username, enabled) {
  const [status, setStatus] = useState(() => followCache.get(username)?.follow_status || null);
  const [profile, setProfile] = useState(() => followCache.get(username) || null);
  useEffect(() => {
    if (!enabled || followCache.has(username)) return;
    let live = true;
    api(`/users/${username}`)
      .then((u) => {
        followCache.set(username, u);
        if (live) { setStatus(u.follow_status); setProfile(u); }
      })
      .catch(() => {});
    return () => { live = false; };
  }, [username, enabled]);
  // Follows, or unfollows when already following (or requested).
  const follow = async () => {
    if (!signedIn(tr("follow {name}", { name: username }))) return;
    const was = status || "none";
    const on = was === "none";
    setStatus(on ? "accepted" : "none");
    try {
      const r = await api(`/users/${username}/follow`, { method: on ? "POST" : "DELETE" });
      const s = on ? r?.follow_status || "accepted" : "none";
      const prev = followCache.get(username);
      if (prev) {
        const delta = (s === "accepted" ? 1 : 0) - (prev.follow_status === "accepted" ? 1 : 0);
        followCache.set(username, { ...prev, follow_status: s, followers_count: Math.max(0, (prev.followers_count || 0) + delta) });
      }
      setProfile(followCache.get(username) || null);
      setStatus(s);
    } catch (e) {
      setStatus(was);
      toast(e.message);
    }
  };
  return [status, follow, profile];
}

