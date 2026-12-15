import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { timeAgo } from "../lib/format";
import { usePaged, useOnScreen } from "../lib/hooks";
import Avatar from "../components/Avatar";
import Icon from "../components/Icon";

const TEXT = {
  like: "liked your post.",
  comment: "commented:",
  reply: "replied to your comment:",
  comment_like: "liked your comment:",
  follow: "started following you.",
  follow_request: "wants to follow you.",
  follow_accept: "accepted your follow request.",
  mention: "mentioned you:",
  tag: "tagged you in a post.",
  repost: "reposted your post.",
  vouch: "vouched that you're a real person.",
  credit: "credited you on a post. Accept to add it to your profile.",
  credit_accept: "accepted your credit.",
  met: "confirmed you met in person.",
  quote: "quoted your post.",
  support_reply: "replied to your ticket:",
  support_status: "updated your ticket:",
};
const BADGE = { like: "heartFill", comment_like: "heartFill", comment: "comment", reply: "comment", mention: "comment", follow: "tag", follow_request: "tag", follow_accept: "check", tag: "tag", repost: "repost", vouch: "seal", credit: "seal", credit_accept: "check", met: "handshake", quote: "quote", support_reply: "support", support_status: "support" };

function section(iso) {
  const days = (Date.now() - new Date(iso).getTime()) / 86400000;
  if (days < 1) return "Today";
  if (days < 7) return "This week";
  if (days < 30) return "This month";
  return "Earlier";
}

function FollowButton({ n }) {
  const [status, setStatus] = useState(n.follow_status);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      const r = await api(`/users/${n.actor.username}/follow`, { method: status === "none" ? "POST" : "DELETE" });
      setStatus(r.follow_status);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={status === "none" ? "btn primary small" : "btn small"} disabled={busy} onClick={toggle}>
      {status === "accepted" ? "Following" : status === "pending" ? "Requested" : "Follow back"}
    </button>
  );
}

function RequestButtons({ n }) {
  const [done, setDone] = useState(null);
  const act = async (action) => {
    await api(`/me/follow-requests/${n.actor.username}/${action}`, { method: "POST" }).catch(() => {});
    setDone(action);
  };
  if (done) return <span className="muted small">{done === "accept" ? "Accepted" : "Removed"}</span>;
  return (
    <>
      <button className="btn primary small" onClick={() => act("accept")}>Confirm</button>
      <button className="btn small" onClick={() => act("decline")}>Delete</button>
    </>
  );
}

/** Support news comes from the team, not from one admin's personal account. */
function SupportItem({ n }) {
  const t = n.ticket;
  const solved = n.kind === "support_status" && (t.status === "resolved" || t.status === "closed");
  return (
    <Link to={`/support/${t.id}`} className={n.read ? "notif plain" : "notif plain unread"}>
      <span className="notif-avatar support-avatar" aria-hidden><Icon name="support" size={22} /></span>
      <span className="notif-text">
        <b>Human support</b> {solved ? (t.status === "closed" ? "closed your ticket:" : "marked your ticket solved:") : TEXT[n.kind]}{" "}
        <span className="notif-snippet">#{t.number} {t.subject}</span> <span className="muted">{timeAgo(n.created_at)}</span>
      </span>
    </Link>
  );
}

function Item({ n }) {
  if (n.ticket) return <SupportItem n={n} />;
  const raw = n.comment?.body || (n.kind === "mention" && n.post?.caption) || "";
  // The server sends the first 120 characters; show that it was cut.
  const snippet = raw.length >= 120 ? `${raw.trimEnd()}…` : raw;
  const link = n.post ? `/p/${n.post.id}` : `/${n.actor.username}`;
  return (
    <div className={n.read ? "notif" : "notif unread"}>
      <Link to={`/${n.actor.username}`} className="notif-avatar plain" aria-label={`${n.actor.username}'s profile`}>
        <Avatar user={n.actor} size={44} />
        <span className={`notif-badge k-${n.kind}`}><Icon name={BADGE[n.kind]} size={11} stroke={2.6} /></span>
      </Link>
      <Link to={link} className="notif-text plain">
        <b>{n.actor.username}</b> {TEXT[n.kind]} {snippet && <span className="notif-snippet">{snippet}</span>} <span className="muted">{timeAgo(n.created_at)}</span>
      </Link>
      <div className="notif-end">
        {n.kind === "follow_request" ? (
          <RequestButtons n={n} />
        ) : ["follow", "follow_accept"].includes(n.kind) ? (
          <FollowButton n={n} />
        ) : n.post?.thumb_url ? (
          <Link to={link}><img className="notif-thumb" src={n.post.thumb_url} alt="" /></Link>
        ) : n.post ? (
          <Link to={link} className="notif-thumb text">{(n.post.caption || "").slice(0, 30)}</Link>
        ) : null}
      </div>
    </div>
  );
}

export default function Activity() {
  const feed = usePaged(async (cursor) => {
    const r = await api(`/notifications${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    return { items: r.items, next: r.next_cursor };
  }, []);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  useEffect(() => {
    api("/notifications/read", { method: "POST" })
      .then(() => window.dispatchEvent(new Event("notifications-read")))
      .catch(() => {});
  }, []);

  let last = null;
  return (
    <div className="page narrow">
      <h1 className="large-title">Notifications</h1>
      {feed.items.map((n) => {
        const s = section(n.created_at);
        const head = s !== last ? <h3 className="notif-section">{s}</h3> : null;
        last = s;
        return (
          <div key={n.id}>
            {head}
            <Item n={n} />
          </div>
        );
      })}
      {feed.loading && Array.from({ length: 4 }, (_, i) => <div key={i} className="notif skeleton-row"><span className="skeleton sk-avatar" /><span className="skeleton sk-line" /></div>)}
      {!feed.loading && !feed.error && feed.items.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Icon name="heart" size={40} stroke={1.4} /></div>
          <p className="strong">Activity on your posts</p>
          <p>When someone likes, comments, follows or mentions you, you'll see it here.</p>
        </div>
      )}
      {feed.error && <p className="error center">{feed.error}</p>}
      <div ref={sentinel} />
    </div>
  );
}
