import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { announce } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { duration, timeAgo } from "../lib/format";
import { isTeam } from "../lib/moderation";
import { usePaged } from "../lib/hooks";
import Avatar from "./Avatar";
import { GifPicker, UploadButton, VoiceRecorder } from "./Pickers";
import Icon from "./Icon";
import { toast } from "./PostCard";
import ReportModal from "./ReportModal";
import HumanBadge from "./HumanBadge";
import RichText from "./RichText";
import { cooldownLabel } from "./Credits";
import { insertAfter } from "../lib/cache";
import { draftOf, keepDraft } from "../lib/drafts";
import { useWritingLog } from "./HumanSignals";
import { needAccount, signedIn } from "../lib/join";
import { tr, trn } from "../lib/tr";
import { RowsSkeleton } from "./Skeleton";
import LoadError from "./LoadError";

function Attachment({ c }) {
  if (c.attachment_type === "gif" || c.attachment_type === "image") return <img className="comment-img" src={c.attachment_url} alt={c.attachment_type === "gif" ? tr("GIF from {name}", { name: c.author.username }) : tr("Photo from {name}", { name: c.author.username })} loading="lazy" />;
  if (c.attachment_type === "audio")
    return (
      <div className="audio-row">
        <audio controls preload="none" src={c.attachment_url} />
        <span className="muted tiny">{duration(c.duration_ms)}</span>
      </div>
    );
  return null;
}

function Comment({ c, post, onReply, onDeleted, onReplyDeleted, isReply }) {
  const { user } = useAuth();
  const [liked, setLiked] = useState(c.liked);
  const [likes, setLikes] = useState(c.like_count);
  const [showReplies, setShowReplies] = useState(false);
  const [reporting, setReporting] = useState(false);
  const replies = usePaged(
    async (cursor) => {
      if (!showReplies) return { items: [], next: null };
      const r = await api(`/comments/${c.id}/replies${cursor ? `?cursor=${cursor}` : ""}`);
      return { items: r.items, next: r.next_cursor };
    },
    [c.id, showReplies, c.reply_count]
  );
  // Your own reply shows right away instead of hiding behind "View replies".
  useEffect(() => {
    if (c.justReplied) setShowReplies(true);
  }, [c.justReplied]);
  const like = async () => {
    if (!signedIn(tr("like comments"))) return;
    const was = liked;
    setLiked(!was);
    setLikes(likes + (was ? -1 : 1));
    try {
      const r = await api(`/comments/${c.id}/like`, { method: was ? "DELETE" : "POST" });
      setLikes(r.like_count);
    } catch (e) {
      setLiked(was);
      setLikes(likes);
      toast(e.message);
    }
  };
  const canDelete = !!user && (c.author.id === user.id || post.author.id === user.id || isTeam(user));
  const remove = async () => {
    try {
      await api(`/comments/${c.id}`, { method: "DELETE" });
    } catch (e) {
      return toast(e.message);
    }
    const putBack = onDeleted(c);
    const undo = async () => {
      try {
        await api(`/comments/${c.id}/restore`, { method: "POST" });
        putBack();
      } catch (e) {
        toast(e.message);
      }
    };
    toast(c.reply_count > 0 ? tr("Comment and its replies deleted") : tr("Comment deleted"), { action: tr("Undo"), onAction: undo });
  };
  return (
    <div className={isReply ? "comment reply" : "comment"}>
      <Link to={`/${c.author.username}`} aria-label={tr("{name}'s profile", { name: c.author.username })}><Avatar user={c.author} size={30} /></Link>
      <div className="grow">
        <div>
          <Link to={`/${c.author.username}`} className="strong plain">{c.author.username}</Link><HumanBadge user={c.author} size={13} />{" "}
          {c.body && <RichText text={c.body} />}
          {c.typed_live && <span className="typed-mark" title={tr("Typed by hand in Human, almost nothing pasted")}><Icon name="keyboard" size={12} label={tr("Typed by hand")} /></span>}
        </div>
        <Attachment c={c} />
        <div className="comment-meta muted tiny">
          <span>{timeAgo(c.created_at)}</span>
          {likes > 0 && <span>{trn(likes, "{n} like", "{n} likes")}</span>}
          <button className="btn link tiny" onClick={() => signedIn(tr("reply")) && onReply(isReply ? { ...c, id: c.parent_id } : c)}>{tr("Reply")}</button>
          {canDelete && <button className="btn link tiny" onClick={remove}>{tr("Delete")}</button>}
          {user && c.author.id !== user.id && <button className="btn link tiny" onClick={() => setReporting(true)}>{tr("Report")}</button>}
        </div>
        {!isReply && c.reply_count > 0 && (
          <button className="btn link tiny muted" aria-expanded={showReplies} onClick={() => setShowReplies(!showReplies)}>
            <span aria-hidden="true">── </span>{showReplies ? tr("Hide replies") : tr("View replies ({reply_count})", { reply_count: c.reply_count })}
          </button>
        )}
        {showReplies && replies.items.map((r) => (
          <Comment key={r.id} c={r} post={post} onReply={onReply} isReply onDeleted={(x) => onReplyDeleted(c, x)} />
        ))}
        {showReplies && replies.hasMore && !replies.loading && <button className="btn link tiny" onClick={replies.more}>{tr("More replies")}</button>}
      </div>
      <button className={liked ? "act small liked" : "act small"} onClick={like} aria-label={liked ? tr("Unlike comment") : tr("Like comment")} aria-pressed={liked}><Icon name={liked ? "heartFill" : "heart"} size={16} /></button>
      {reporting && <ReportModal who={c.author} targetType="comment" targetId={c.id} onClose={() => setReporting(false)} />}
    </div>
  );
}

export function CommentComposer({ post, replyTo, clearReply, onPosted }) {
  const { user } = useAuth();
  const [body, setBody] = useState("");
  const writing = useWritingLog();
  const [gif, setGif] = useState(null);
  const [media, setMedia] = useState(null);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef(null);
  // Tapping Reply puts the cursor in the box.
  useEffect(() => {
    if (replyTo) input.current?.focus();
  }, [replyTo]);

  // Words nobody posted yet are there again next time. They count as pasted, not typed.
  const draft = `comment:${post.id}`;
  const me = user?.id;
  const type = (words) => {
    writing.record(words);
    setBody(words);
    keepDraft(draft, me, words.trim() ? words : null);
  };
  const { markPaste, record } = writing;
  useEffect(() => {
    if (!me) return;
    let live = true;
    draftOf(draft, me).then((words) => {
      if (!live || !words || input.current?.value) return;
      markPaste();
      record(words);
      setBody(words);
    });
    return () => (live = false);
  }, [draft, me, markPaste, record]);

  const submit = async (extra = {}) => {
    setBusy(true);
    setError("");
    try {
      const c = await api(`/posts/${post.id}/comments`, {
        method: "POST",
        once: true,
        body: { body, parent_id: replyTo?.id, gif_url: gif || undefined, media_id: media?.id, writing: body.trim() ? writing.events() || undefined : undefined, ...extra },
      });
      setBody("");
      if (extra.body === undefined) keepDraft(draft, me, null);
      writing.reset();
      setGif(null);
      setMedia(null);
      clearReply?.();
      onPosted(c);
      announce(replyTo ? tr("Reply posted") : tr("Comment posted"));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (post.comments_disabled) return <div className="composer muted small center">{tr("Comments are off for this post.")}</div>;
  if (!user) {
    return (
      <div className="composer guest-composer">
        <button className="btn wide" onClick={() => needAccount(tr("comment"))}>{tr("Log in or sign up to comment")}</button>
      </div>
    );
  }

  return (
    <div className="composer">
      {post.comment_cooldown > 0 && (
        <div className="slow-note">{tr("Slow comments · one every {time} per person. Make it count.", { time: cooldownLabel(post.comment_cooldown) })}</div>
      )}
      {replyTo && (
        <div className="muted tiny">{tr("Replying to @{name}", { name: replyTo.author.username })} <button className="btn link tiny" onClick={clearReply}>{tr("Cancel")}</button></div>
      )}
      {(gif || media) && (
        <div className="attach-preview">
          <img src={gif || media.thumb_url || media.url} alt="" />
          <button className="btn link" onClick={() => { setGif(null); setMedia(null); }}>{tr("Remove")}</button>
        </div>
      )}
      {picker && <GifPicker onPick={(u) => { setGif(u); setMedia(null); setPicker(false); }} onClose={() => setPicker(false)} />}
      <form className="composer-row" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <input ref={input} aria-label={replyTo ? tr("Reply to {name}", { name: replyTo.author.username }) : tr("Add a comment")} placeholder={tr("Add a comment…")} value={body} onChange={(e) => type(e.target.value)} onPaste={writing.markPaste} onDrop={writing.markPaste} maxLength={2200} />
        <button type="button" className="btn small" aria-expanded={picker} aria-label={tr("Add a GIF")} onClick={() => setPicker(!picker)}>{tr("GIF")}</button>
        <UploadButton accept="image/*" label={<Icon name="image" size={20} />} title={tr("Add a photo")} className="icon-btn" onUploaded={(m) => { setMedia(m); setGif(null); }} />
        <VoiceRecorder maxMs={60000} onDone={(m) => submit({ media_id: m.id, gif_url: undefined, body: "" })} />
        <button className="btn primary small" disabled={busy || (!body.trim() && !gif && !media)}>{tr("Post|verb")}</button>
      </form>
      {error && <p role="alert" className="error small">{error}</p>}
    </div>
  );
}

export default function Comments({ post, onCountChange }) {
  const [replyTo, setReplyTo] = useState(null);
  const list = usePaged(async (cursor) => {
    const r = await api(`/posts/${post.id}/comments${cursor ? `?cursor=${cursor}` : ""}`);
    return { items: r.items, next: r.next_cursor };
  }, [post.id]);
  // Undo can come after more changes, so it always adds to the count as it is by then.
  const count = useRef(onCountChange);
  count.current = onCountChange;
  const remove = (c) => {
    const before = list.items[list.items.indexOf(c) - 1];
    list.setItems((all) => all.filter((x) => x.id !== c.id));
    count.current?.(-1 - c.reply_count);
    return () => {
      list.setItems((all) => insertAfter(all, c, before));
      count.current?.(1 + c.reply_count);
    };
  };
  const removeReply = (parent) => {
    const change = (by) => {
      list.setItems((all) => all.map((x) => (x.id === parent.id ? { ...x, reply_count: Math.max(0, x.reply_count + by) } : x)));
      count.current?.(by);
    };
    change(-1);
    return () => change(1);
  };
  return (
    <div className="comments">
      <div className="comment-list">
        {list.items.map((c) => (
          <Comment key={c.id} c={c} post={post} onReply={setReplyTo} onDeleted={remove} onReplyDeleted={removeReply} />
        ))}
        {list.loading && <RowsSkeleton count={list.items.length ? 1 : 3} avatar={32} />}
        {!list.loading && !list.error && list.items.length === 0 && <p className="muted small center">{tr("No comments yet. Start the conversation.")}</p>}
        {list.hasMore && !list.loading && !list.error && <button className="btn link small" onClick={list.more}>{tr("Load more comments")}</button>}
        {list.error && <LoadError message={list.error} onRetry={list.retry} />}
      </div>
      <CommentComposer
        post={post}
        replyTo={replyTo}
        clearReply={() => setReplyTo(null)}
        onPosted={(c) => {
          onCountChange?.(1);
          if (c.parent_id) list.setItems(list.items.map((x) => (x.id === c.parent_id ? { ...x, reply_count: x.reply_count + 1, justReplied: c.id } : x)));
          else list.setItems([...list.items, c]);
        }}
      />
    </div>
  );
}
