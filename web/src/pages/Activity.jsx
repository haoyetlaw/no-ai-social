import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { glide } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { usePaged, useOnScreen } from "../lib/hooks";
import { postPath } from "../lib/links";
import { live } from "../lib/live";
import { FILTERS, KIND_LABEL, OWN_NEWS, TEXT, actorNames, groupNotifications } from "../lib/notifications";
import { locale, tr, trn } from "../lib/tr";
import Avatar from "../components/Avatar";
import Icon from "../components/Icon";
import Menu from "../components/Menu";
import { setPostAlerts, toast } from "../components/PostCard";
import { RowsSkeleton } from "../components/Skeleton";

const BADGE = { like: "heartFill", comment_like: "heartFill", comment: "comment", reply: "comment", mention: "at", follow: "tag", follow_request: "tag", follow_accept: "check", tag: "tag", repost: "repost", vouch: "seal", credit: "seal", credit_accept: "check", met: "handshake", quote: "quote", post: "bell", support_reply: "support", support_status: "support" };

/** The words after the names in a grouped row: "liked your post." */
const GROUP_TEXT = {
  like: tr("liked your post."),
  comment_like: tr("liked your comment:"),
  repost: tr("reposted your post."),
  follow: tr("started following you."),
  follow_accept: tr("accepted your follow requests."),
  vouch: tr("vouched that you're a real person."),
};

function FollowButton({ n }) {
  const [status, setStatus] = useState(n.follow_status);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      const r = await api(`/users/${n.actor.username}/follow`, { method: status === "none" ? "POST" : "DELETE" });
      setStatus(r.follow_status);
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={status === "none" ? "btn primary small" : "btn small"} disabled={busy} onClick={toggle}>
      {status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : tr("Follow back")}
    </button>
  );
}

function RequestButtons({ n, onDone }) {
  const [done, setDone] = useState(null);
  const act = async (action) => {
    try {
      await api(`/me/follow-requests/${n.actor.username}/${action}`, { method: "POST" });
      setDone(action);
      onDone();
    } catch (e) {
      toast(e.message);
    }
  };
  if (done) return <span className="muted small">{done === "accept" ? tr("Accepted") : tr("Removed")}</span>;
  return (
    <>
      <button className="btn primary small" onClick={() => act("accept")}>{tr("Confirm")}</button>
      <button className="btn small" onClick={() => act("decline")}>{tr("Delete")}</button>
    </>
  );
}

/** Support news comes from the team, not from one admin's personal account. */
function SupportRow({ n, onRead, onRemove }) {
  const t = n.ticket;
  const solved = n.kind === "support_status" && (t.status === "resolved" || t.status === "closed");
  const read = () => !n.read && onRead([n.id], true);
  return (
    <div className={n.read ? "notif" : "notif unread"}>
      <Link to={`/support/${t.id}`} className="notif-avatar support-avatar plain" aria-hidden tabIndex={-1} onClick={read}><Icon name="support" size={22} /></Link>
      <div className="notif-text">
        <Link to={`/support/${t.id}`} className="plain" onClick={read}>
          <b>{tr("Human support")}</b> {solved ? (t.status === "closed" ? tr("closed your ticket:") : tr("marked your ticket solved:")) : TEXT[n.kind]}{" "}
          <span className="notif-snippet">#{t.number} {t.subject}</span> <span className="muted">{timeAgo(n.created_at)}</span>
        </Link>
      </div>
      <div className="notif-end">
        <Menu
          label={tr("Notification options")}
          triggerClass="icon-btn notif-menu"
          items={[
            { label: n.read ? tr("Mark as unread") : tr("Mark as read"), icon: "check", onClick: () => onRead([n.id], !n.read) },
            { label: tr("Remove"), icon: "trash", onClick: () => onRemove([n.id]) },
          ]}
        />
      </div>
    </div>
  );
}

/** Members dispute your post, or a moderator has checked it. */
function OwnPostRow({ n, onRead, onRemove }) {
  const read = () => !n.read && onRead([n.id], true);
  const to = `/p/${n.post.id}`;
  return (
    <div className={n.read ? "notif" : "notif unread"}>
      <Link to={to} className="notif-avatar support-avatar plain" aria-hidden tabIndex={-1} onClick={read}><Icon name={n.kind === "ai_cleared" ? "shield" : "flag"} size={22} /></Link>
      <div className="notif-text">
        <Link to={to} className="plain" onClick={read}>{TEXT[n.kind]} <span className="muted">{timeAgo(n.created_at)}</span></Link>
      </div>
      <div className="notif-end">
        {n.post.thumb_url
          ? <Link to={to} onClick={read}><img className="notif-thumb" src={n.post.thumb_url} alt="" /></Link>
          : <Link to={to} className="notif-thumb text" onClick={read}>{(n.post.caption || "").slice(0, 30)}</Link>}
        <Menu
          label={tr("Notification options")}
          triggerClass="icon-btn notif-menu"
          items={[
            { label: n.read ? tr("Mark as unread") : tr("Mark as read"), icon: "check", onClick: () => onRead([n.id], !n.read) },
            { label: tr("Remove"), icon: "trash", onClick: () => onRemove([n.id]) },
          ]}
        />
      </div>
    </div>
  );
}

/** One row: a single notification, or several people doing the same thing. */
function Row({ row, onRead, onRemove, onMuteKind, onMutePost }) {
  const [open, setOpen] = useState(false);
  const n = row.items[0];
  if (n.ticket) return <SupportRow n={n} onRead={onRead} onRemove={onRemove} />;
  if (OWN_NEWS.includes(n.kind) && n.post) return <OwnPostRow n={n} onRead={onRead} onRemove={onRemove} />;
  const many = row.items.length > 1;
  const unread = row.items.some((x) => !x.read);
  const raw = n.comment?.body || (["mention", "quote", "post"].includes(n.kind) && n.post?.caption) || "";
  // The server sends the first 120 characters; show that it was cut.
  const snippet = raw.length >= 120 ? `${raw.trimEnd()}…` : raw;
  const link = n.post ? postPath(n.post.id, n.comment?.id) : `/${n.actor.username}`;
  const ids = row.items.map((x) => x.id);
  const [names, others] = actorNames(row.items);
  const people = [...new Map(row.items.map((x) => [x.actor.username, x.actor])).values()];
  const read = () => unread && onRead(ids, true);

  return (
    <div className={unread ? "notif unread" : "notif"}>
      <Link to={`/${n.actor.username}`} className={many && people.length > 1 ? "notif-avatar stacked plain" : "notif-avatar plain"} aria-label={tr("{name}'s profile", { name: n.actor.username })} onClick={read}>
        {many && people.length > 1 ? (
          <>
            <Avatar user={people[1]} size={32} />
            <Avatar user={people[0]} size={32} />
          </>
        ) : (
          <Avatar user={n.actor} size={44} />
        )}
        <span className={`notif-badge k-${n.kind}`}><Icon name={BADGE[n.kind] || "bell"} size={11} stroke={2.6} /></span>
      </Link>
      <div className="notif-text">
        <Link to={link} className="plain" onClick={read}>
          {names.map((u, i) => (
            <span key={u}>{i > 0 && (i === names.length - 1 && !others ? ` ${tr("and")} ` : ", ")}<b>{u}</b></span>
          ))}
          {others > 0 && <> {trn(others, "and <b>{n} other</b>", "and <b>{n} others</b>", { b: (c) => <b>{c}</b> })}</>}{" "}
          {many ? GROUP_TEXT[n.kind] || TEXT[n.kind] : TEXT[n.kind]} {snippet && <span className="notif-snippet">{snippet}</span>}{" "}
          <span className="muted">{timeAgo(n.created_at)}</span>
        </Link>
        {people.length > 2 && (
          <button className="notif-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? tr("Hide") : tr("See all {n}", { n: people.length })}
          </button>
        )}
        {open && (
          <div className="notif-people">
            {people.map((u) => (
              <Link key={u.username} to={`/${u.username}`} className="notif-person plain" onClick={read}>
                <Avatar user={u} size={24} /> <span>{u.username}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
      <div className="notif-end">
        {n.kind === "follow_request" ? (
          <RequestButtons n={n} onDone={read} />
        ) : ["follow", "follow_accept"].includes(n.kind) && !many ? (
          <FollowButton n={n} />
        ) : n.post?.thumb_url ? (
          <Link to={link} onClick={read}><img className="notif-thumb" src={n.post.thumb_url} alt="" /></Link>
        ) : n.post && n.kind !== "post" ? (
          <Link to={link} className="notif-thumb text" onClick={read}>{(n.post.caption || "").slice(0, 30)}</Link>
        ) : null}
        <Menu
          label={tr("Notification options")}
          triggerClass="icon-btn notif-menu"
          items={[
            { label: unread ? tr("Mark as read") : tr("Mark as unread"), icon: "check", onClick: () => onRead(ids, unread) },
            { label: many ? tr("Remove these") : tr("Remove"), icon: "trash", onClick: () => onRemove(ids) },
            { label: tr("Turn off {kind} notifications", { kind: (KIND_LABEL[n.kind] || tr("these")).toLowerCase() }), icon: "bellOff", onClick: () => onMuteKind(n.kind) },
            n.post && { label: n.post.alerts_off ? tr("Turn on notifications for this post") : tr("Turn off notifications for this post"), icon: n.post.alerts_off ? "bell" : "bellOff", onClick: () => onMutePost(n.post.id, !n.post.alerts_off) },
          ]}
        />
      </div>
    </div>
  );
}

const EMPTY = {
  all: [tr("Activity on your posts"), tr("When someone likes, comments, follows or mentions you, you'll see it here.")],
  unread: [tr("You're all caught up"), tr("Nothing unread. Enjoy your day.")],
  mentions: [tr("No comments or mentions yet"), tr("Replies, comments, quotes and @mentions show up here.")],
  likes: [tr("No likes yet"), tr("Likes and reposts of your posts show up here.")],
  people: [tr("No one new yet"), tr("New followers, requests, vouches, credits and posts you asked to hear about show up here.")],
};

export default function Activity() {
  const { user, setUser } = useAuth();
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.some(([k]) => k === params.get("f")) ? params.get("f") : "all";
  const [counts, setCounts] = useState(null);
  const [fresh, setFresh] = useState(false);

  const feed = usePaged(async (cursor) => {
    const q = new URLSearchParams();
    if (cursor) q.set("cursor", cursor);
    if (filter !== "all") q.set("filter", filter);
    const r = await api(`/notifications${q.size ? `?${q}` : ""}`);
    return { items: r.items, next: r.next_cursor };
  }, [filter]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());

  const loadCounts = useCallback(() => api("/notifications/unread").then(setCounts).catch(() => {}), []);
  const markSeen = useCallback(() => {
    api("/notifications/seen", { method: "POST" })
      .then(() => window.dispatchEvent(new Event("notifications-read")))
      .catch(() => {});
  }, []);

  useEffect(() => {
    markSeen();
    loadCounts();
  }, [markSeen, loadCounts]);

  // New ones arrive live: slip them in when the top of the list is in view, else offer a button.
  const { reload } = feed;
  useEffect(
    () =>
      live.on((ev) => {
        if (ev.type !== "notification") return;
        loadCounts();
        if (!document.hidden) markSeen();
        if (window.scrollY < 240) reload();
        else setFresh(true);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadCounts, markSeen, filter]
  );

  const showNew = () => {
    setFresh(false);
    window.scrollTo({ top: 0, behavior: glide() });
    feed.reload();
  };

  const setRead = async (ids, read) => {
    feed.setItems((list) => list.map((x) => (ids.includes(x.id) ? { ...x, read } : x)));
    try {
      await api("/notifications/read", { method: "POST", body: { ids, read } });
      loadCounts();
    } catch (e) {
      toast(e.message);
    }
  };

  const markAll = async () => {
    feed.setItems((list) => list.map((x) => ({ ...x, read: true })));
    try {
      await api("/notifications/read", { method: "POST", body: {} });
      loadCounts();
      window.dispatchEvent(new Event("notifications-read"));
    } catch (e) {
      toast(e.message);
    }
  };

  const remove = async (ids) => {
    feed.setItems((list) => list.filter((x) => !ids.includes(x.id)));
    await Promise.all(ids.map((id) => api(`/notifications/${id}`, { method: "DELETE" }).catch(() => {})));
    loadCounts();
  };

  const muteKind = async (kind) => {
    const off = [...new Set([...(user.notify_off || []), kind])];
    try {
      setUser(await api("/me", { method: "PATCH", body: { notify_off: off } }));
      toast(tr("{kind} turned off. Change it in Settings.", { kind: KIND_LABEL[kind] || tr("These") }));
    } catch (e) {
      toast(e.message);
    }
  };

  const mutePost = async (id, off) => {
    if (!(await setPostAlerts(id, off, () => mutePost(id, false)))) return;
    feed.setItems((list) => list.map((x) => (x.post?.id === id ? { ...x, post: { ...x.post, alerts_off: off } } : x)));
  };

  const rows = groupNotifications(feed.items);
  const unreadTotal = counts?.unread || 0;
  const badge = (k) => (k === "unread" ? counts?.unread : counts?.by_filter?.[k]) || 0;
  let last = null;
  const [emptyTitle, emptyText] = EMPTY[filter];

  return (
    <div className="page narrow notif-page">
      <header className="notif-head">
        <h1 className="large-title">{tr("Notifications")}</h1>
        <div className="row gap">
          <button className="btn small" disabled={!unreadTotal} onClick={markAll} aria-label={tr("Mark all as read")} title={tr("Mark all as read")}>
            <Icon name="check" size={18} /> <span className="btn-words">{tr("Mark all as read")}</span>
          </button>
          <Link className="icon-btn plain" to="/settings?s=notifications" aria-label={tr("Notification settings")} title={tr("Notification settings")}>
            <Icon name="settings" size={20} />
          </Link>
        </div>
      </header>

      <div className="notif-filters" role="tablist" aria-label={tr("Show")}>
        {FILTERS.map(([k, label]) => (
          <button
            key={k}
            role="tab"
            aria-selected={filter === k}
            className={filter === k ? "chip on" : "chip"}
            onClick={() => setParams(k === "all" ? {} : { f: k }, { replace: true })}
          >
            {label}
            {k !== "all" && badge(k) > 0 && <span className="chip-count">{badge(k) > 99 ? "99+" : badge(k)}</span>}
          </button>
        ))}
      </div>

      {user.notify_paused_until && new Date(user.notify_paused_until) > new Date() && (
        <div className="notif-paused">
          <Icon name="bellOff" size={18} />
          <span className="grow">{tr("Paused until {until}. They still collect here.", { until: new Date(user.notify_paused_until).toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }) })}</span>
          <button className="btn small" onClick={async () => setUser(await api("/me", { method: "PATCH", body: { pause_minutes: 0 } }))}>{tr("Resume")}</button>
        </div>
      )}

      {fresh && (
        <button className="notif-fresh" onClick={showNew}>
          <Icon name="up" size={16} /> {tr("New notifications")}
        </button>
      )}

      <div aria-live="polite" aria-busy={feed.loading}>
        {rows.map((row) => {
          const head = row.section !== last ? <h2 className="notif-section">{row.section}</h2> : null;
          last = row.section;
          return (
            <div key={row.key}>
              {head}
              <Row row={row} onRead={setRead} onRemove={remove} onMuteKind={muteKind} onMutePost={mutePost} />
            </div>
          );
        })}
      </div>
      {feed.loading && <RowsSkeleton count={feed.items.length ? 2 : 7} thumb />}
      {!feed.loading && !feed.error && feed.items.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Icon name={filter === "unread" ? "ok" : "bell"} size={40} stroke={1.4} /></div>
          <p className="strong">{emptyTitle}</p>
          <p>{emptyText}</p>
          {filter !== "all" && <button className="btn small" onClick={() => setParams({}, { replace: true })}>{tr("Show everything")}</button>}
        </div>
      )}
      {feed.error && (
        <div className="empty">
          <p className="error">{feed.error}</p>
          <button className="btn small" onClick={feed.reload}>{tr("Try again")}</button>
        </div>
      )}
      <div ref={sentinel} />
    </div>
  );
}
