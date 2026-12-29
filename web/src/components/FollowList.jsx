import { useRef, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useDebounced, useOnScreen, usePaged } from "../lib/hooks";
import { toast } from "../lib/toast";
import { tr } from "../lib/tr";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import LoadError from "./LoadError";
import Modal from "./Modal";
import { RowsSkeleton } from "./Skeleton";
import { followLabel, useFollowButton } from "./useFollow";
import UserRow from "./UserRow";

const PAGE = 30; // as in api/src/routes/users.rs
/** Below this, everyone is in view after a flick or two. */
const WORTH_SEARCHING = 12;

function Row({ u, onOpen, onRemove, onStatus }) {
  const { user: me } = useAuth();
  const [status, toggle, busy] = useFollowButton(u, u.follow_status);
  const flip = async () => {
    const next = await toggle();
    if (next) onStatus(u, next);
  };
  return (
    <UserRow user={u} onClick={onOpen}>
      {me?.id !== u.id && (
        <button className={status === "none" ? "btn primary small" : "btn small"} disabled={busy} onClick={flip}>{followLabel(status, u.follows_you)}</button>
      )}
      {onRemove && <button className="icon-btn" onClick={() => onRemove(u)} aria-label={tr("Remove {name}", { name: u.username })} title={tr("Remove")}><Icon name="close" size={18} /></button>}
    </UserRow>
  );
}

/** Everyone who follows someone, or whom they follow: `kind` is "followers" or "following". */
export default function FollowList({ username, kind, total, onClose, isMe }) {
  const [typed, setTyped] = useState("");
  const q = useDebounced(typed).trim();
  // Who left the list since it loaded. The server counts without them, so the next page starts earlier.
  const gone = useRef(new Set());
  const feed = usePaged(async (cursor) => {
    if (!cursor) gone.current.clear();
    const offset = Math.max(0, (cursor || 0) - gone.current.size);
    const items = await api(`/users/${username}/${kind}?offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ""}`);
    return { items, next: items.length < PAGE ? null : (cursor || 0) + PAGE };
  }, [username, kind, q]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());

  const remove = async (u) => {
    if (!(await ask(tr("Remove {name}?", { name: u.username }), { body: tr("They'll stop following you. They aren't told, and can follow you again."), confirm: tr("Remove"), danger: true }))) return;
    try {
      await api(`/users/${u.username}/follower`, { method: "DELETE" });
      gone.current.add(u.id);
      feed.setItems((list) => list.filter((x) => x.id !== u.id));
    } catch (e) {
      toast(e.message);
    }
  };
  // Someone you unfollow stays in view, with a button to follow them again.
  const changed = (u, status) => {
    if (!isMe || kind !== "following") return;
    if (status === "accepted") gone.current.delete(u.id);
    else gone.current.add(u.id);
  };
  return (
    <Modal title={kind === "followers" ? tr("Followers") : tr("Following")} onClose={onClose}>
      {total > WORTH_SEARCHING && <input type="search" className="follow-search" aria-label={tr("Search people")} placeholder={tr("Search people")} value={typed} onChange={(e) => setTyped(e.target.value)} />}
      {feed.items.map((u) => (
        <Row key={u.id} u={u} onOpen={onClose} onStatus={changed} onRemove={isMe && kind === "followers" ? remove : undefined} />
      ))}
      {feed.loading && <RowsSkeleton count={feed.items.length ? 2 : 4} avatar={44} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && !feed.items.length && <p className="muted center">{q ? tr("Nobody here is called that.") : tr("Nobody yet.")}</p>}
      <div ref={sentinel} />
    </Modal>
  );
}
