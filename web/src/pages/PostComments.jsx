import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { insertAfter } from "../lib/cache";
import { describePost } from "../lib/format";
import { useOnScreen, usePaged } from "../lib/hooks";
import { useTitle } from "../lib/nav";
import { tr } from "../lib/tr";
import { Comment, CommentComposer } from "../components/Comments";
import Icon from "../components/Icon";
import LoadError from "../components/LoadError";
import { RowsSkeleton } from "../components/Skeleton";

const FILTERS = [["all", tr("All")], ["waiting", tr("Not answered")], ["hidden", tr("Hidden")]];

const EMPTY = {
  all: [tr("No comments yet"), tr("When people comment on your posts, you'll see it all here.")],
  waiting: [tr("Everyone has an answer"), tr("Comments you haven't replied to show up here.")],
  hidden: [tr("Nothing is hidden"), tr("Comments you hide, and ones with your hidden words, wait here.")],
};

function Row({ item, me, answering, onAnswer, onChange, onDeleted, onBlocked, onPosted }) {
  const { comment: c, hidden } = item;
  const post = { ...item.post, author: me };
  return (
    <li className="inbox-row">
      <Link to={hidden ? `/p/${post.id}` : `/p/${post.id}?c=${c.id}`} className="inbox-post plain">
        <span className="inbox-thumb">{post.thumb_url ? <img src={post.thumb_url} alt="" loading="lazy" /> : <span aria-hidden="true">“</span>}</span>
        <span className="one-line grow">{post.text || describePost({ ...post, media: [] })}</span>
        {hidden && <span className="pill">{hidden === "words" ? tr("Has a hidden word") : tr("Hidden by you")}</span>}
      </Link>
      <Comment c={c} post={post} hidden={!!hidden} onReply={onAnswer} onChange={onChange} onDeleted={onDeleted} onReplies={(_, by) => onChange({ ...c, reply_count: Math.max(0, c.reply_count + by) })} onBlocked={onBlocked} />
      {answering && <CommentComposer key={answering.replyTo || answering.id} post={{ ...post, comment_cooldown: 0 }} draftName={`reply:${c.id}`} replyTo={answering} clearReply={() => onAnswer(null)} onPosted={onPosted} near={[c.author]} />}
    </li>
  );
}

/** Everything people wrote under your posts, to answer, hide or delete from one place. */
export default function PostComments() {
  useTitle(tr("Comments on your posts"));
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.some(([k]) => k === params.get("f")) ? params.get("f") : "all";
  const [answering, setAnswering] = useState(null); // { row, to }
  const list = usePaged(async (cursor) => {
    const q = new URLSearchParams({ filter });
    if (cursor) q.set("cursor", cursor);
    const r = await api(`/me/comments?${q}`);
    return { items: r.items, next: r.next_cursor };
  }, [filter]);
  const sentinel = useOnScreen(() => list.hasMore && list.more());
  // Replies have rows of their own here, and go and come back with the comment they're under.
  const remove = (item) => {
    const gone = list.items.filter((x) => x.id === item.id || x.comment.parent_id === item.id);
    const before = new Map(gone.map((x) => [x.id, list.items[list.items.indexOf(x) - 1]]));
    const ids = new Set(gone.map((x) => x.id));
    list.setItems((all) => all.filter((x) => !ids.has(x.id)));
    return () => list.setItems((all) => gone.reduce((now, x) => insertAfter(now, x, before.get(x.id)), all));
  };
  const threadOf = (x) => x.comment.parent_id || x.id;
  const change = (item) => (c) => list.setItems((all) => all.map((x) => (x.id === item.id ? { ...x, comment: { ...x.comment, ...c } } : x)));
  const blocked = (id) => {
    const theirs = new Set(list.items.filter((x) => x.comment.author.id === id).map((x) => x.id));
    list.setItems((all) => all.filter((x) => x.comment.author.id !== id && !theirs.has(x.comment.parent_id)));
  };
  const posted = (item) => (c) => {
    // One answer counts for everyone who wrote in the thread before it.
    if (filter === "waiting") return list.setItems((all) => all.filter((x) => threadOf(x) !== threadOf(item)));
    // A reply that answers a reply has its thread on the post.
    if (!item.comment.parent_id) change(item)({ reply_count: item.comment.reply_count + 1, newReply: c });
  };
  const [title, text] = EMPTY[filter];
  return (
    <div className="page narrow">
      <h1 className="large-title">{tr("Comments on your posts")}</h1>
      <p className="muted small">{tr("Newest first. Hidden ones are only seen by you and the person who wrote them.")} <Link to="/settings?s=privacy&focus=words">{tr("Choose hidden words")}</Link></p>
      <div className="segmented full" role="group" aria-label={tr("Show")}>
        {FILTERS.map(([k, label]) => (
          <button key={k} className={k === filter ? "on" : ""} aria-pressed={k === filter} onClick={() => { setAnswering(null); setParams(k === "all" ? {} : { f: k }, { replace: true }); }}>{label}</button>
        ))}
      </div>
      <ul className="inbox-list">
        {list.items.map((item) => (
          <Row
            key={item.id}
            item={item}
            me={user}
            answering={answering?.row === item.id ? answering.to : null}
            onAnswer={(to) => setAnswering(to && { row: item.id, to })}
            onChange={change(item)}
            onDeleted={() => remove(item)}
            onBlocked={blocked}
            onPosted={posted(item)}
          />
        ))}
      </ul>
      {list.loading && <RowsSkeleton count={list.items.length ? 2 : 6} avatar={32} />}
      {list.error && <LoadError message={list.error} onRetry={list.retry} />}
      {!list.loading && !list.error && list.items.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Icon name={filter === "waiting" ? "ok" : "comment"} size={40} stroke={1.4} /></div>
          <p className="strong">{title}</p>
          <p>{text}</p>
        </div>
      )}
      <div ref={sentinel} />
    </div>
  );
}
