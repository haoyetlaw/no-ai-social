import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { announce, glide } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { rightSize } from "../lib/data";
import { duration, timeAgo } from "../lib/format";
import { isTeam } from "../lib/moderation";
import { usePaged } from "../lib/hooks";
import Avatar from "./Avatar";
import { ask } from "./Dialogs";
import MentionBox from "./MentionBox";
import Menu from "./Menu";
import SortPick from "./SortPick";
import { GifPicker, UploadButton, VoiceRecorder } from "./Pickers";
import Icon from "./Icon";
import { copyLink, toast } from "./PostCard";
import ReportModal from "./ReportModal";
import HumanBadge from "./HumanBadge";
import RichText from "./RichText";
import { cooldownLabel } from "./Credits";
import { forgetLists, insertAfter } from "../lib/cache";
import { followEnded } from "./useFollow";
import { draftOf, keepDraft } from "../lib/drafts";
import { useWritingLog } from "./HumanSignals";
import { needAccount, signedIn } from "../lib/join";
import { isEnter } from "../lib/keys";
import { useEscape } from "../lib/layers";
import { tr, trn } from "../lib/tr";
import { RowsSkeleton } from "./Skeleton";
import LoadError from "./LoadError";

function Attachment({ c }) {
  if (c.attachment_type === "gif" || c.attachment_type === "image") return <img className="comment-img" src={rightSize({ url: c.attachment_url, variants: c.variants })} alt={c.attachment_type === "gif" ? tr("GIF from {name}", { name: c.author.username }) : tr("Photo from {name}", { name: c.author.username })} loading="lazy" />;
  if (c.attachment_type === "audio")
    return (
      <div className="audio-row">
        <audio controls preload="none" src={c.attachment_url} />
        <span className="muted tiny">{duration(c.duration_ms)}</span>
      </div>
    );
  return null;
}

/** How long the server lets you edit a comment. */
const EDIT_MS = 15 * 60 * 1000;

function EditComment({ c, onSaved, onClose }) {
  const [body, setBody] = useState(c.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef(null);
  useEffect(() => {
    box.current.focus();
    box.current.setSelectionRange(c.body.length, c.body.length);
  }, [c.body]);
  useEscape(onClose);
  const save = async () => {
    if (busy || (!body.trim() && !c.attachment_type)) return;
    setBusy(true);
    setError("");
    try {
      onSaved(await api(`/comments/${c.id}`, { method: "PATCH", body: { body } }));
      announce(tr("Comment saved"));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <form className="comment-edit" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <MentionBox ref={box} className="composer-input" aria-label={tr("Edit comment")} value={body} onChange={setBody} maxLength={2200} onKeyDown={(e) => { if (isEnter(e) && !e.shiftKey) { e.preventDefault(); save(); } }} />
      <div className="row gap">
        <button className="btn primary small" disabled={busy || (!body.trim() && !c.attachment_type)}>{tr("Save")}</button>
        <button type="button" className="btn small" onClick={onClose}>{tr("Cancel")}</button>
      </div>
      {error && <p role="alert" className="error small">{error}</p>}
    </form>
  );
}

/** Chinese, Japanese and Korean characters take the room of two others. */
const WIDE = /[\u1100-\u11ff\u2e80-\ud7a3\uf900-\ufaff\uff00-\uff60]/g;

function Words({ c }) {
  const [all, setAll] = useState(false);
  const long = c.body.length + (c.body.match(WIDE)?.length || 0) > 480 || c.body.split("\n").length > 8;
  return (
    <>
      <span className={long && !all ? "comment-text cut" : "comment-text"}><RichText text={c.body} /></span>
      {long && <button className="btn link tiny" aria-expanded={all} onClick={() => setAll(!all)}>{all ? tr("Show less") : tr("…more")}</button>}
    </>
  );
}

/**
 * One comment, with its replies. `onChange(c)` gets it changed, `onDeleted(c)` takes it out of the list and
 * returns how to put it back. `isReply`: it's shown under the comment it answers. `hidden`: it's on your page
 * of hidden comments. `onGone(c)` hears about any comment or reply that went away.
 */
export function Comment({ c, post, onReply, onChange, onDeleted, onReplies, onBlocked, onGone, isReply, hidden }) {
  const { user } = useAuth();
  const [liked, setLiked] = useState(c.liked);
  const [likes, setLikes] = useState(c.like_count);
  const [showReplies, setShowReplies] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [editing, setEditing] = useState(false);
  const box = useRef(null);
  const replies = usePaged(
    async (cursor) => {
      if (!showReplies) return { items: [], next: null };
      const r = await api(`/comments/${c.id}/replies${cursor ? `?cursor=${cursor}` : ""}`);
      return { items: r.items, next: r.next_cursor };
    },
    [c.id, showReplies]
  );
  // Your new replies show right away, at the end, even when the ones before them aren't loaded.
  const [added, setAdded] = useState([]);
  const { newReply, linkedReply, linked } = c;
  useEffect(() => {
    if (!newReply) return;
    setAdded((all) => [...all, newReply]);
    setShowReplies(true);
  }, [newReply]);
  useEffect(() => {
    if (linkedReply) setShowReplies(true);
  }, [linkedReply]);
  // A link to one comment goes to it.
  useEffect(() => {
    if (linked) box.current.scrollIntoView({ block: "center", behavior: glide() });
  }, [linked]);
  const [first, setFirst] = useState(linkedReply);
  const loaded = replies.items.filter((r) => r.id !== first?.id);
  const shown = [...(first ? [first] : []), ...loaded, ...added.filter((r) => !loaded.some((x) => x.id === r.id))];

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
  const own = c.author.id === user?.id;
  const myPost = !!user && post.author.id === user.id;
  const canDelete = own || myPost || isTeam(user);

  const changeReply = (r) => {
    const swap = (all) => all.map((x) => (x.id === r.id ? { ...x, ...r } : x));
    if (first?.id === r.id) setFirst({ ...first, ...r });
    replies.setItems(swap);
    setAdded(swap);
  };
  const removeReply = (r) => {
    const from = replies.items.some((x) => x.id === r.id) ? replies.setItems : setAdded;
    const before = replies.items[replies.items.findIndex((x) => x.id === r.id) - 1];
    const without = (all) => all.filter((x) => x.id !== r.id);
    if (first?.id === r.id) setFirst(null);
    replies.setItems(without);
    setAdded(without);
    onReplies(c, -1);
    onGone?.(r);
    return () => {
      from((all) => (from === setAdded ? [...without(all), r] : insertAfter(all, r, before)));
      onReplies(c, 1);
    };
  };

  /** Does something that takes the comment away, and offers to undo it. */
  const takeAway = async (go, back, said, as = c) => {
    try {
      await go();
    } catch (e) {
      return toast(e.message);
    }
    const putBack = onDeleted(as);
    const undo = () => back().then(putBack).catch((e) => toast(e.message));
    toast(said, { action: tr("Undo"), onAction: undo });
  };
  const hiding = (on) => api(`/comments/${c.id}/hide`, { method: on ? "POST" : "DELETE" });
  const remove = () =>
    takeAway(
      () => api(`/comments/${c.id}`, { method: "DELETE" }),
      () => api(`/comments/${c.id}/restore`, { method: "POST" }),
      c.reply_count > 0 ? tr("Comment and its replies deleted") : tr("Comment deleted")
    );
  const hide = () => takeAway(() => hiding(true), () => hiding(false), tr("Hidden from everyone except {name}", { name: c.author.username }), { ...c, pinned: false }); // hiding unpins
  const show = () => takeAway(() => hiding(false), () => hiding(true), tr("Everyone can see it again"));
  const pin = async () => {
    try {
      await api(`/comments/${c.id}/pin`, { method: c.pinned ? "DELETE" : "POST" });
      onChange({ ...c, pinned: !c.pinned });
      toast(c.pinned ? tr("Comment unpinned") : tr("Pinned. It comes first now."));
    } catch (e) {
      toast(e.message);
    }
  };
  const block = async () => {
    const name = c.author.username;
    if (!(await ask(tr("Delete and block {name}?", { name }), { body: tr("Their comment goes, and they won't be able to see or comment on your posts. They aren't told."), confirm: tr("Block"), danger: true }))) return;
    try {
      await api(`/comments/${c.id}`, { method: "DELETE" });
      await api(`/users/${name}/block`, { method: "POST" });
    } catch (e) {
      return toast(e.message);
    }
    forgetLists();
    followEnded(name);
    onDeleted(c);
    onBlocked?.(c.author.id);
    toast(tr("Blocked {name}", { name }));
  };

  return (
    <div ref={box} className={`comment${isReply ? " reply" : ""}${linked ? " linked" : ""}`}>
      <Link to={`/${c.author.username}`} aria-label={tr("{name}'s profile", { name: c.author.username })}><Avatar user={c.author} size={isReply ? 26 : 32} /></Link>
      <div className="grow comment-main">
        {c.pinned && <div className="comment-pinned muted tiny"><Icon name="pinFill" size={12} /> {tr("Pinned by {name}", { name: post.author.username })}</div>}
        <div>
          <Link to={`/${c.author.username}`} className="strong plain">{c.author.username}</Link><HumanBadge user={c.author} size={13} />
          {" "}{c.author.id === post.author.id && <span className="author-mark">{tr("Author")}</span>}{" "}
          {c.reply_to_name && <Link to={`/${c.reply_to_name}`} className="reply-to">@{c.reply_to_name}</Link>}{c.reply_to_name && " "}
          {!editing && c.body && <Words key={c.body} c={c} />}
          {!editing && c.typed_live && <span className="typed-mark" title={tr("Typed by hand in Human, almost nothing pasted")}><Icon name="keyboard" size={12} label={tr("Typed by hand")} /></span>}
        </div>
        {editing && <EditComment c={c} onSaved={(now) => onChange({ ...c, body: now.body, edited: now.edited, typed_live: now.typed_live })} onClose={() => setEditing(false)} />}
        <Attachment c={c} />
        <div className="comment-meta muted tiny">
          <span>{timeAgo(c.created_at)}{c.edited && ` · ${tr("Edited")}`}</span>
          {likes > 0 && <span>{trn(likes, "{n} like", "{n} likes")}</span>}
          {c.liked_by_author && (
            <span className="author-liked" role="img" aria-label={tr("Liked by {name}", { name: post.author.username })} title={tr("Liked by {name}", { name: post.author.username })}>
              <Avatar user={post.author} size={16} /><Icon name="heartFill" size={10} />
            </span>
          )}
          {hidden
            ? <button className="btn link tiny" onClick={show}>{tr("Show to everyone")}</button>
            : !post.comments_disabled && <button className="btn link tiny" onClick={() => signedIn(tr("reply")) && onReply(c.parent_id ? { ...c, id: c.parent_id, replyTo: c.id } : c)}>{tr("Reply")}</button>}
          <Menu
            label={tr("Comment options")}
            triggerClass="icon-btn comment-more"
            trigger={<Icon name="more" size={18} />}
            items={[
              own && c.body && Date.now() - new Date(c.created_at) < EDIT_MS && { label: tr("Edit"), icon: "compose", onClick: () => setEditing(true) },
              myPost && !c.parent_id && !hidden && { label: c.pinned ? tr("Unpin") : tr("Pin"), icon: c.pinned ? "pinOff" : "pin", onClick: pin },
              !hidden && { label: tr("Copy link"), icon: "copy", onClick: () => copyLink(post, c) },
              myPost && !own && !hidden && { label: tr("Hide"), icon: "eyeOff", onClick: hide },
              user && !own && { label: tr("Report"), icon: "flag", onClick: () => setReporting(true) },
              canDelete && { label: tr("Delete"), icon: "trash", danger: true, onClick: remove },
              myPost && !own && { label: tr("Delete and block"), icon: "shieldAlert", danger: true, onClick: block },
            ]}
          />
        </div>
        {!isReply && !hidden && c.reply_count > 0 && (
          <button className="btn link tiny muted" aria-expanded={showReplies} onClick={() => { setShowReplies(!showReplies); setFirst(null); }}>
            <span aria-hidden="true">── </span>{showReplies ? tr("Hide replies") : tr("View replies ({reply_count})", { reply_count: c.reply_count })}
          </button>
        )}
        {showReplies && shown.map((r) => (
          <Comment key={r.id} c={r} post={post} onReply={onReply} isReply onChange={changeReply} onDeleted={removeReply} onBlocked={onBlocked} onGone={onGone} />
        ))}
        {showReplies && replies.loading && <RowsSkeleton count={1} avatar={26} />}
        {showReplies && replies.error && <LoadError message={replies.error} onRetry={replies.retry} />}
        {showReplies && replies.hasMore && !replies.loading && !replies.error && <button className="btn link tiny" onClick={replies.more}>{tr("More replies")}</button>}
      </div>
      {!hidden && <button className={liked ? "act small liked" : "act small"} onClick={like} aria-label={liked ? tr("Unlike comment") : tr("Like comment")} aria-pressed={liked}><Icon name={liked ? "heartFill" : "heart"} size={16} /></button>}
      {reporting && <ReportModal who={c.author} targetType="comment" targetId={c.id} onClose={() => setReporting(false)} />}
    </div>
  );
}

export function CommentComposer({ post, replyTo, clearReply, onPosted, near, draftName }) {
  const { user } = useAuth();
  const [body, setBody] = useState("");
  const writing = useWritingLog();
  const [gif, setGif] = useState(null);
  const [media, setMedia] = useState(null);
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef(null);
  const answers = useRef(replyTo);
  answers.current = replyTo;
  // Tapping Reply puts the cursor in the box.
  useEffect(() => {
    if (replyTo) input.current?.focus();
  }, [replyTo]);

  // Words nobody posted yet are there again next time. They count as pasted, not typed.
  const draft = draftName || `comment:${post.id}`;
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
        body: { body, parent_id: replyTo?.id, reply_to: replyTo?.replyTo, gif_url: gif || undefined, media_id: media?.id, writing: body.trim() ? writing.events() || undefined : undefined, ...extra },
      });
      // A voice comment goes by itself: what was being written stays, for the next one.
      let rest = "";
      if (extra.body === undefined) {
        // On a slow connection someone may have gone on writing, or picked another picture.
        const now = input.current?.value ?? body;
        rest = (now.startsWith(body) ? now.slice(body.length) : now).trimStart();
        setBody(rest);
        keepDraft(draft, me, rest || null);
        writing.reset();
        if (rest) {
          writing.markPaste();
          writing.record(rest);
        }
        setGif((g) => (g === gif ? null : g));
        setMedia((m) => (m === media ? null : m));
      }
      // Unless they're on to answering someone else.
      if (!rest && answers.current === replyTo) clearReply?.();
      onPosted(c);
      announce(replyTo ? tr("Reply posted") : tr("Comment posted"));
    } catch (e) {
      if (extra.media_id) throw e; // the recorder says so, and keeps the recording
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const ready = !busy && (!!body.trim() || !!gif || !!media);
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
        <MentionBox
          ref={input}
          className="composer-input"
          aria-label={replyTo ? tr("Reply to {name}", { name: replyTo.author.username }) : tr("Add a comment")}
          placeholder={replyTo ? tr("Reply…") : tr("Add a comment…")}
          value={body}
          onChange={type}
          onPaste={writing.markPaste}
          onDrop={writing.markPaste}
          onKeyDown={(e) => {
            if (!isEnter(e) || e.shiftKey) return;
            e.preventDefault();
            if (ready) submit();
          }}
          near={near}
          maxLength={2200}
        />
        <button type="button" className="btn small" aria-expanded={picker} aria-label={tr("Add a GIF")} onClick={() => setPicker(!picker)}>{tr("GIF")}</button>
        <UploadButton accept="image/*" label={<Icon name="image" size={20} />} title={tr("Add a photo")} className="icon-btn" onUploaded={(m) => { setMedia(m); setGif(null); }} />
        <VoiceRecorder maxMs={60000} onDone={(m) => submit({ media_id: m.id, gif_url: undefined, body: "" })} />
        <button className="btn primary small" disabled={!ready}>{tr("Post|verb")}</button>
      </form>
      {error && <p role="alert" className="error small">{error}</p>}
    </div>
  );
}

const ORDERS = [["top", tr("Top")], ["new", tr("Newest")], ["old", tr("Oldest")]];

/** The comments of a post and the box to add one. `link`: the id of a comment to show first and point out. */
export default function Comments({ post, onCountChange, link }) {
  const { user } = useAuth();
  const [replyTo, setReplyTo] = useState(null);
  const [round, setRound] = useState(0);
  const [sort, setSort] = useState("top");
  const [seen, setSeen] = useState(null); // a link that was followed before the order changed
  const target = link && link !== seen ? link : null;
  const list = usePaged(async (cursor) => {
    const q = new URLSearchParams({ sort });
    if (cursor) q.set("cursor", cursor);
    const [r, one] = await Promise.all([
      api(`/posts/${post.id}/comments?${q}`),
      !cursor && target ? api(`/comments/${target}`).catch((e) => toast(e.message)) : null,
    ]);
    if (one?.comment.post_id !== post.id) return { items: r.items, next: r.next_cursor };
    const first = { ...one.comment, linked: !one.reply, linkedReply: one.reply && { ...one.reply, linked: true } };
    return { items: [first, ...r.items.filter((c) => c.id !== first.id)], next: r.next_cursor };
  }, [post.id, sort, target]);
  const order = (to) => {
    setSeen(link);
    setSort(to);
  };
  // Undo can come after more changes, so it always adds to the count as it is by then.
  const count = useRef(onCountChange);
  count.current = onCountChange;
  // A newly pinned one takes the place of the one before it, at the top.
  const change = (c) =>
    list.setItems((all) => {
      const next = all.map((x) => (x.id === c.id ? { ...x, ...c } : c.pinned ? { ...x, pinned: false } : x));
      return c.pinned ? [...next.filter((x) => x.pinned), ...next.filter((x) => !x.pinned)] : next;
    });
  // Nobody can answer a comment that isn't there.
  const gone = (c) => setReplyTo((to) => (to && [to.id, to.replyTo].includes(c.id) ? null : to));
  const remove = (c) => {
    gone(c);
    const before = list.items[list.items.findIndex((x) => x.id === c.id) - 1];
    list.setItems((all) => all.filter((x) => x.id !== c.id));
    count.current?.(-1 - c.reply_count);
    return () => {
      list.setItems((all) => insertAfter(all, { ...c, linked: false, newReply: undefined }, before));
      count.current?.(1 + c.reply_count);
    };
  };
  const replies = (parent, by) => {
    list.setItems((all) => all.map((x) => (x.id === parent.id ? { ...x, reply_count: Math.max(0, x.reply_count + by) } : x)));
    count.current?.(by);
  };
  const posted = (c) => {
    if (c.parent_id) {
      list.setItems((all) => all.map((x) => (x.id === c.parent_id ? { ...x, newReply: c } : x)));
      return replies({ id: c.parent_id }, 1);
    }
    count.current?.(1);
    list.setItems((all) => {
      if (sort === "old") return [...all, c];
      const at = all[0]?.pinned ? 1 : 0;
      return [...all.slice(0, at), c, ...all.slice(at)];
    });
  };
  const has = useRef(0);
  has.current = post.comment_count;
  // Their other comments go too, with the replies to them. Only the server knows how many that is.
  const blocked = async (id) => {
    list.setItems((all) => all.filter((x) => x.author.id !== id));
    setReplyTo((to) => (to?.author.id === id ? null : to));
    setRound((n) => n + 1); // open replies load again, without theirs
    const now = await api(`/posts/${post.id}`).catch(() => null);
    if (now) count.current?.(now.comment_count - has.current);
  };
  const near = useMemo(() => [...new Map([post.author, ...list.items.map((c) => c.author)].map((u) => [u.id, u])).values()].filter((u) => u.id !== user?.id), [post.author, list.items, user?.id]);
  return (
    <div className="comments">
      {(post.comment_count > 2 || sort !== "top") && <SortPick value={sort} options={ORDERS} onChange={order} />}
      <div className="comment-list">
        {list.items.map((c) => (
          <Comment
            key={`${c.id} ${round}`}
            c={c}
            post={post}
            onReply={setReplyTo}
            onChange={change}
            onDeleted={remove}
            onReplies={replies}
            onBlocked={blocked}
            onGone={gone}
          />
        ))}
        {list.loading && <RowsSkeleton count={list.items.length ? 1 : 3} avatar={32} />}
        {!list.loading && !list.error && list.items.length === 0 && <p className="muted small center">{tr("No comments yet. Start the conversation.")}</p>}
        {list.hasMore && !list.loading && !list.error && <button className="btn link small" onClick={list.more}>{tr("Load more comments")}</button>}
        {list.error && <LoadError message={list.error} onRetry={list.retry} />}
      </div>
      <CommentComposer post={post} replyTo={replyTo} clearReply={() => setReplyTo(null)} onPosted={posted} near={near} />
    </div>
  );
}
