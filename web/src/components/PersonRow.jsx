import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { count } from "../lib/format";
import Avatar from "./Avatar";
import HumanBadge from "./HumanBadge";
import Icon from "./Icon";
import { toast } from "./PostCard";
import { signedIn } from "../lib/join";
import { tr } from "../lib/tr";

/**
 * A search result for a person: who they are, how you're connected, and Follow / Message.
 * `compact` leaves out Message. `onStatus` hears about follows and unfollows.
 */
export default function PersonRow({ user: u, compact, onStatus }) {
  const { user: me } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState(u.follow_status || "none");
  const [busy, setBusy] = useState(false);
  const isMe = me?.id === u.id;
  const settle = (s) => {
    setStatus(s);
    onStatus?.(s);
  };
  const follow = async () => {
    if (!signedIn(tr("follow {name}", { name: u.username }))) return;
    setBusy(true);
    try {
      if (status === "none") {
        const r = await api(`/users/${u.username}/follow`, { method: "POST" });
        settle(r.follow_status || (u.is_private ? "pending" : "accepted"));
      } else {
        await api(`/users/${u.username}/follow`, { method: "DELETE" });
        settle("none");
      }
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const message = async () => {
    if (!signedIn(tr("message {name}", { name: u.username }))) return;
    try {
      const c = await api("/conversations", { method: "POST", body: { usernames: [u.username] } });
      navigate(`/messages/${c.id}`);
    } catch (e) {
      toast(e.message);
    }
  };
  const facts = [
    `@${u.username}`,
    u.followers_count != null && `${count(u.followers_count)} ${u.followers_count === 1 ? "follower" : "followers"}`,
    u.follows_you && tr("Follows you"),
    u.mutual_count > 0 && tr("{mutual_count} mutual", { mutual_count: u.mutual_count }),
  ].filter(Boolean);
  return (
    <div className="person-row">
      <Link to={`/${u.username}`} className="person-main plain">
        <Avatar user={u} size={52} />
        <span className="person-text">
          <span className="strong">
            {u.display_name || u.username}
            <HumanBadge user={u} size={14} />
            {u.is_private && <span className="lock" title={tr("Private account")}><Icon name="lock" size={12} /></span>}
          </span>
          <span className="muted small">{facts.join(" · ")}</span>
          {u.bio && <span className="small person-bio">{u.bio}</span>}
        </span>
      </Link>
      {!isMe && (
        <span className="person-actions">
          <button className={status === "none" ? "btn primary small" : "btn small"} disabled={busy} onClick={follow}>
            {status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : u.follows_you ? tr("Follow back") : tr("Follow")}
          </button>
          {!compact && <button className="btn small icon-only" onClick={message} aria-label={tr("Message {name}", { name: u.username })} title={tr("Message")}><Icon name="messages" size={16} /></button>}
        </span>
      )}
    </div>
  );
}
