import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { feedPlaysItself, rightSize } from "../lib/data";
import { useAuth } from "../lib/auth";
import { count, describePost, duration, timeAgo, nameOf } from "../lib/format";
import { isTeam } from "../lib/moderation";
import Avatar from "./Avatar";
import Menu from "./Menu";
import Modal from "./Modal";
import PostMedia from "./PostMedia";
import ReportModal from "./ReportModal";
import RichText from "./RichText";
import ShareModal from "./ShareModal";
import Icon from "./Icon";
import HumanBadge from "./HumanBadge";
import { AiEditedNote, ProofModal } from "./Proof";
import { ProcessStrip, ShotStamp } from "./Provenance";
import { forgetSubtitles, loadSubtitles } from "../lib/subtitles";
import { SubtitleEditor, SubtitlesRows } from "./Subtitles";
import { AltEditor, Poll, PromptLine, QuoteEmbed, TypedStamp } from "./HumanSignals";
import CreateWindow from "./CreateWindow";
import { lazyWindow } from "../lib/lazyPage";
import { useSeen } from "../lib/views";
import { resumeAt } from "./VideoPlayer";
import { AdultsOnlyMark, AdultsOnlySwitch } from "./Safety";
import { CooldownPicker, CreditRequest, CreditsLine } from "./Credits";
import { ask, tell } from "./Dialogs";
import { signedIn } from "../lib/join";
import { dropKept, patchKept } from "../lib/cache";
import { postPath } from "../lib/links";
import { copyText } from "../lib/clipboard";
import { toast } from "../lib/toast";
import { locale, tr, trn } from "../lib/tr";

// Only for your own posts, so they load when they're opened.
const PostNumbers = lazyWindow(() => import("./PostNumbers"));
const SeriesModal = lazyWindow(() => import("./Series").then((m) => ({ default: m.SeriesModal })));

/** Like, repost and save with instant feedback; rolls back if the server says no. */
export function usePostActions(initial, onChange) {
  const [p, setP] = useState(initial);
  // The list it's in has loaded again, and may know more: new likes, an edited caption, another name.
  const [from, setFrom] = useState(initial);
  if (from !== initial) {
    setFrom(initial);
    setP(initial);
  }
  const update = (next) => {
    setP(next);
    patchKept(next);
    onChange?.(next);
  };
  const toggle = async (field, path, countField) => {
    if (!signedIn(field === "liked" ? tr("like posts") : field === "saved" ? tr("save posts") : tr("repost"))) return false;
    const was = p[field];
    const optimistic = { ...p, [field]: !was };
    if (countField) optimistic[countField] = p[countField] + (was ? -1 : 1);
    update(optimistic);
    try {
      const r = await api(`/posts/${p.id}/${path}`, { method: was ? "DELETE" : "POST" });
      update({ ...optimistic, liked: r.liked, saved: r.saved, reposted: r.reposted, like_count: r.like_count, repost_count: r.repost_count });
      return true;
    } catch (e) {
      update(p);
      toast(e.message);
      return false;
    }
  };
  return {
    p,
    setP: update,
    like: () => toggle("liked", "like", "like_count"),
    likeOnly: () => !p.liked && toggle("liked", "like", "like_count"),
    save: () => toggle("saved", "save"),
    repost: () => toggle("reposted", "repost", "repost_count"),
  };
}

export { toast };

/** Logged-out visitors can still pass a post on: Share copies its link. Also for one comment on it. */
export function copyLink(p, comment) {
  const url = `${location.origin}${postPath(p.id, comment?.id)}`;
  copyText(url).then((ok) => (ok ? toast(tr("Link copied")) : tell(tr("Copy this link"), url)));
}

export function ActionBar({ a, onComment, vertical, compact, pills }) {
  const { p } = a;
  const { user } = useAuth();
  const [sharing, setSharing] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const own = p.author.id === user?.id;
  const canQuote = !p.author.is_private || own;
  const counts = vertical || compact || pills;
  const size = compact ? 19 : pills ? 20 : 26;
  // Compact rows (text posts) leave zero counts blank, like a quiet conversation.
  const n = (v) => (compact && !v ? "" : count(v || 0));
  // Screen readers hear the count that others see beside the icon.
  const named = (what, v) => (counts && v ? `${what}, ${count(v)}` : what);
  const likes = p.likes_hidden && !own ? null : p.like_count;
  const reposts = p.repost_count + (p.quote_count || 0);
  const like = (
    <button key="like" className={p.liked ? "act act-like liked" : "act act-like"} onClick={a.like} aria-label={named(p.liked ? tr("Unlike") : tr("Like"), likes)}>
      <span className="act-icon"><Icon name={p.liked ? "heartFill" : "heart"} size={size} /></span>
      {counts && <span className="act-n">{likes === null ? "" : n(likes)}</span>}
    </button>
  );
  const comment = (
    <button key="comment" className="act act-comment" onClick={onComment} aria-label={named(tr("Comment"), p.comment_count)} disabled={p.comments_disabled && !own}>
      <span className="act-icon"><Icon name="comment" size={size} /></span>
      {counts && <span className="act-n">{n(p.comment_count)}</span>}
    </button>
  );
  // One tap reposts, another tap undoes it. You can't repost your own posts or private ones;
  // quoting lives in the share sheet.
  const canRepost = !own && !p.author.is_private;
  const repost = (
    <button
      key="repost"
      className={p.reposted ? "act act-repost reposted" : "act act-repost"}
      onClick={async () => {
        // Visitors who aren't signed in get the join prompt from a.repost().
        if (!user || canRepost || p.reposted) {
          const undoing = p.reposted;
          if ((await a.repost()) && !undoing) toast(tr("Reposted to your profile"));
        } else {
          toast(own ? tr("You can't repost your own post") : tr("Posts from private accounts can't be reposted"));
        }
      }}
      aria-label={named(p.reposted ? tr("Undo repost") : tr("Repost"), reposts)}
      aria-pressed={!!p.reposted}
      title={p.reposted ? tr("Undo repost") : tr("Repost")}
    >
      <span className="act-icon"><Icon name="repost" size={size} /></span>
      {counts && <span className="act-n">{n(reposts)}</span>}
    </button>
  );
  const share = (
    <button key="share" className="act act-share" onClick={() => (user ? setSharing(true) : copyLink(p))} aria-label={tr("Share")}>
      <span className="act-icon"><Icon name="send" size={size} /></span>
      {vertical && <span className="act-n">{count(p.share_count)}</span>}
      {pills && <span className="act-n">{tr("Share")}</span>}
    </button>
  );
  const save = (
    <button key="save" className={p.saved ? "act act-save saved" : "act act-save"} onClick={a.save} aria-label={p.saved ? tr("Unsave") : tr("Save")}>
      <span className="act-icon"><Icon name={p.saved ? "bookmarkFill" : "bookmark"} size={size} /></span>
      {pills && <span className="act-n">{p.saved ? tr("Saved") : tr("Save")}</span>}
    </button>
  );
  // Same order everywhere: like, comment, repost, share, then save.
  const row = vertical || pills || compact
    ? [like, comment, repost, share, save]
    : [like, comment, repost, share, <span key="grow" className="grow" />, save];
  return (
    <>
      <div className={vertical ? "actions vertical" : compact ? "actions compact" : pills ? "actions pills" : "actions"} onClick={compact ? (e) => e.stopPropagation() : undefined}>
        {row}
      </div>
      {quoting && <CreateWindow initialType="text" quote={p} onClose={() => setQuoting(false)} />}
      {sharing && <ShareModal post={p} onClose={() => setSharing(false)} onShared={(v) => a.setP({ ...a.p, share_count: v })} onQuote={canQuote ? () => signedIn(tr("quote posts")) && setQuoting(true) : undefined} />}
    </>
  );
}

/** Edit a caption or turn comments on and off. */
export function EditPostModal({ p, onClose, onSaved }) {
  const [caption, setCaption] = useState(p.caption);
  const [title, setTitle] = useState(p.title || "");
  const [off, setOff] = useState(p.comments_disabled);
  const [cooldown, setCooldown] = useState(p.comment_cooldown || 0);
  const [adults, setAdults] = useState(!!p.adults_only);
  const { user } = useAuth();
  const [alt, setAlt] = useState(() => p.media.map((m) => m.alt || ""));
  const [subs, setSubs] = useState(null); // every item's subtitles, once they've been opened
  const [editing, setEditing] = useState(null); // which video's subtitles are open
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await api(`/posts/${p.id}`, { method: "PATCH", body: { caption, comments_disabled: off, comment_cooldown: cooldown, adults_only: adults, ...(p.kind === "video" ? { title } : {}), ...(p.media.length ? { alt } : {}), ...(subs ? { subtitles: subs } : {}) } }));
      if (subs) forgetSubtitles(p.id);
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const videos = p.media.map((m, i) => ({ m, i })).filter(({ m }) => m.media_type === "video");
  const openSubtitles = async ({ index }) => {
    try {
      if (!subs) setSubs(p.media.some((m) => m.subtitles) ? await loadSubtitles(p.id) : p.media.map(() => []));
      setEditing(index);
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <Modal
      title={p.draft ? tr("Edit draft") : tr("Edit post")}
      onClose={onClose}
      footer={
        <div className="row gap">
          {error && <span role="alert" className="error small grow">{error}</span>}
          <span className="grow" />
          <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className="btn primary" disabled={busy || (p.kind === "text" && !caption.trim())} onClick={save}>{tr("Save")}</button>
        </div>
      }
    >
      <div className="stack">
        {p.kind === "video" && <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} placeholder={tr("Title")} aria-label={tr("Title")} />}
        <textarea className="edit-caption" aria-label={tr("Caption")} value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={2200} rows={6} placeholder={tr("Write a caption…")} autoFocus />
        <div className="muted tiny right">{caption.length}/2200</div>
        <label className="row gap">
          <span className="grow">{tr("Turn off comments")}</span>
          <span className="switch"><input type="checkbox" checked={off} onChange={(e) => setOff(e.target.checked)} /><span /></span>
        </label>
        {!off && <CooldownPicker value={cooldown} onChange={setCooldown} />}
        {(!user?.under_18 || p.adults_only) && <AdultsOnlySwitch checked={adults} onChange={setAdults} locked={p.adults_only_by_team} />}
        {p.media.length > 0 && (
          <details className="edit-alt">
            <summary className="small strong">{tr("Descriptions (alt text)")}</summary>
            <AltEditor items={p.media} value={alt} onChange={setAlt} />
          </details>
        )}
        {videos.length > 0 && (
          <details className="edit-alt">
            <summary className="small strong">{tr("Subtitles")}</summary>
            <SubtitlesRows
              items={videos.map(({ m, i }, n) => ({ key: m.id, index: i, number: n + 1, src: m.url, poster: m.thumb_url || undefined, count: subs ? subs[i].length : m.subtitles ? null : 0 }))}
              onOpen={openSubtitles}
            />
          </details>
        )}
        {editing != null && (
          <SubtitleEditor
            src={p.media[editing].url}
            value={subs[editing]}
            onClose={() => setEditing(null)}
            onSave={(lines) => { setSubs(subs.map((x, i) => (i === editing ? lines : x))); setEditing(null); }}
          />
        )}
        {p.typed_live && caption !== p.caption && <p className="muted tiny">{tr("Changing the words removes the Typed by hand mark.")}</p>}
      </div>
    </Modal>
  );
}

const FLAG_REASONS = [
  ["image", tr("The image looks AI-generated")],
  ["video", tr("The video looks AI-generated")],
  ["text", tr("The words read like AI wrote them")],
  ["deepfake", tr("It fakes a real person")],
  ["other", tr("Something else seems generated")],
];

/** Flag a post as looking AI-made. */
function FlagModal({ p, onClose, onDone }) {
  const [reason, setReason] = useState(p.kind === "text" ? "text" : p.kind === "reel" || p.kind === "video" ? "video" : "image");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try {
      const np = await api(`/posts/${p.id}/ai-flag`, { method: "POST", body: { reason } });
      onDone(np);
      toast(
        np.ai_status === "disputed" ? tr("Thanks. This post is marked as disputed.")
          : np.ai_flag_count > p.ai_flag_count ? tr("Thanks. If others agree, it'll be marked as disputed.")
            : tr("Thanks. Moderators can see your flag.")
      );
      onClose();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={tr("Does this look AI-made?")} onClose={onClose}
      footer={<div className="row gap"><span className="grow" /><button className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn primary" disabled={busy} onClick={send}>{tr("Flag it")}</button></div>}>
      <p className="muted small">{tr("Human is for things people made. When enough established members flag a post, everyone sees it marked as disputed and the creator can explain how they made it. Flags from new accounts go to the moderators only. A moderator makes the final call. {name} won't see who flagged it.", { name: p.author.username })}</p>
      <div className="stack">
        {FLAG_REASONS.map(([k, label]) => (
          <label key={k} className={reason === k ? "choice on" : "choice"}>
            <input type="radio" name="reason" checked={reason === k} onChange={() => setReason(k)} /> {label}
          </label>
        ))}
      </div>
    </Modal>
  );
}

/** Tells viewers when members dispute a post, and lets the creator answer. */
export function AiNotice({ p, onChanged }) {
  const { user } = useAuth();
  const [answering, setAnswering] = useState(false);
  const [note, setNote] = useState(p.ai_response || "");
  if (p.ai_status === "cleared") {
    return <div className="ai-cleared"><Icon name="seal" size={15} /> {tr("Checked by a moderator: no sign of AI")}</div>;
  }
  if (p.ai_status !== "disputed") return null;
  const own = p.author.id === user?.id;
  const save = async () => {
    try {
      onChanged?.(await api(`/posts/${p.id}/ai-response`, { method: "POST", body: { note } }));
      setAnswering(false);
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <div className="ai-disputed">
      <div className="row gap">
        <Icon name="flag" size={17} />
        <div className="grow">
          <b>{tr("Disputed.")}</b> {trn(p.ai_flag_count, "{n} member thinks this may be AI-made. A moderator will check it.", "{n} members think this may be AI-made. A moderator will check it.")}
        </div>
      </div>
      {p.ai_response && !answering && (
        <blockquote className="ai-response"><span className="tiny muted">{own ? tr("Your answer") : tr("{name} says", { name: p.author.username })}</span>{p.ai_response}</blockquote>
      )}
      {own && !answering && <button className="btn small" onClick={() => setAnswering(true)}>{p.ai_response ? tr("Edit your answer") : tr("Explain how you made it")}</button>}
      {own && answering && (
        <div className="stack">
          <textarea className="edit-caption" aria-label={tr("How you made it")} rows={4} maxLength={600} value={note} onChange={(e) => setNote(e.target.value)} placeholder={tr("What did you use? Camera, brushes, software, drafts… Anything that shows your process.")} autoFocus />
          <div className="row gap"><span className="grow" /><button className="btn small" onClick={() => setAnswering(false)}>{tr("Cancel")}</button><button className="btn primary small" disabled={!note.trim()} onClick={save}>{tr("Post answer")}</button></div>
        </div>
      )}
    </div>
  );
}

/** Turns notifications about one post off or on. Resolves to whether that worked. */
export async function setPostAlerts(id, off, undo) {
  try {
    await api(`/posts/${id}/alerts-off`, { method: off ? "POST" : "DELETE" });
  } catch (e) {
    toast(e.message);
    return false;
  }
  if (off) toast(tr("You won't hear about this post any more."), { action: tr("Undo"), onAction: undo });
  else toast(tr("You'll hear about this post again."));
  return true;
}

/**
 * The "…" menu for a post: edit, pin, delete, flag, report.
 * `onDeleted` takes the post off the screen and may return a function that puts it back (Undo).
 */
export function PostMenu({ p, onDeleted, onChanged }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [reporting, setReporting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [flagging, setFlagging] = useState(false);
  const [numbers, setNumbers] = useState(false);
  const [proof, setProof] = useState(false);
  const [series, setSeries] = useState(false);
  const own = p.author.id === user?.id;
  const unflag = async () => {
    try {
      onChanged?.(await api(`/posts/${p.id}/ai-flag`, { method: "DELETE" }));
      toast(tr("Flag withdrawn"));
    } catch (e) {
      toast(e.message);
    }
  };
  const setPinned = async (on) => {
    try {
      await api(`/posts/${p.id}/pin`, { method: on ? "POST" : "DELETE" });
      onChanged?.({ ...p, pinned: on });
      toast(on ? (p.kind === "reel" ? tr("Pinned to your Shorts tab") : tr("Pinned to your profile")) : tr("Unpinned"));
    } catch (e) {
      toast(e.message);
    }
  };
  const setAlerts = async (off) => {
    if (await setPostAlerts(p.id, off, () => setAlerts(false))) onChanged?.({ ...p, alerts_off: off });
  };
  const setOnHome = async (shown) => {
    try {
      await api(`/posts/${p.id}/home`, { method: shown ? "POST" : "DELETE" });
      onChanged?.({ ...p, hidden_from_home: !shown });
      toast(shown ? tr("Back on the home feed") : tr("Removed from the home feed. It stays on your Shorts tab."));
    } catch (e) {
      toast(e.message);
    }
  };
  const remove = async () => {
    if (!(await ask(p.draft ? tr("Delete this draft?") : tr("Delete this post?"), { body: p.draft ? "" : tr("Its likes, comments and shares go with it."), confirm: tr("Delete"), danger: true }))) return;
    try {
      await api(`/posts/${p.id}`, { method: "DELETE" });
    } catch (e) {
      return toast(e.message);
    }
    const remember = dropKept(p.id);
    const putBack = onDeleted?.(p.id);
    const undo = async () => {
      try {
        await api(`/posts/${p.id}/restore`, { method: "POST" });
        remember();
        putBack?.();
        toast(p.draft ? tr("Your draft is back") : tr("Your post is back"));
      } catch (e) {
        toast(e.message);
      }
    };
    toast(p.draft ? tr("Draft deleted") : tr("Post deleted"), { action: tr("Undo"), onAction: undo });
  };
  return (
    <span className="post-menu" onClick={(e) => e.stopPropagation()}>
      <Menu
        items={[
          { label: tr("Go to post"), onClick: () => navigate(`/p/${p.id}`) },
          { label: tr("Copy link"), onClick: () => copyLink(p) },
          !p.draft && { label: tr("What we know about this post"), onClick: () => setProof(true) },
          own && !p.draft && { label: p.pinned ? tr("Unpin from profile") : tr("Pin to profile"), onClick: () => setPinned(!p.pinned) },
          own && p.kind === "reel" && { label: p.hidden_from_home ? tr("Show on home feed") : tr("Remove from home feed"), onClick: () => setOnHome(p.hidden_from_home) },
          own && !p.draft && { label: tr("See its numbers"), onClick: () => setNumbers(true) },
          !p.draft && (own || p.alerts_off) && { label: p.alerts_off ? tr("Turn on notifications for this post") : tr("Turn off notifications for this post"), onClick: () => setAlerts(!p.alerts_off) },
          own && p.kind === "video" && { label: tr("Add to a series…"), onClick: () => setSeries(true) },
          own && { label: tr("Edit"), onClick: () => setEditing(true) },
          own && { label: tr("Delete"), danger: true, onClick: remove },
          (!own && isTeam(user)) && { label: tr("Remove (moderator)"), danger: true, onClick: remove },
          !own && !p.draft && (p.ai_flagged ? { label: tr("Withdraw AI flag"), onClick: unflag } : { label: tr("Looks AI-made…"), onClick: () => signedIn(tr("flag posts")) && setFlagging(true) }),
          !own && { label: tr("Report"), danger: true, onClick: () => signedIn(tr("report posts")) && setReporting(true) },
        ]}
      />
      {reporting && <ReportModal who={p.author} targetType="post" targetId={p.id} onClose={() => setReporting(false)} />}
      {flagging && <FlagModal p={p} onClose={() => setFlagging(false)} onDone={(np) => onChanged?.(np)} />}
      {proof && <ProofModal p={p} onClose={() => setProof(false)} />}
      {numbers && <PostNumbers p={p} onClose={() => setNumbers(false)} />}
      {series && <SeriesModal p={p} onClose={() => setSeries(false)} />}
      {editing && <EditPostModal p={p} onClose={() => setEditing(false)} onSaved={(np) => onChanged?.({ ...p, ...np })} />}
    </span>
  );
}

export function PostHeader({ p, onDeleted, onChanged, extra }) {
  return (
    <div className="post-head">
      <Link to={`/${p.author.username}`} className="post-head-avatar" aria-hidden="true" tabIndex={-1}><Avatar user={p.author} size={34} /></Link>
      <div className="grow post-head-text">
        <div className="post-head-line">
          <Link to={`/${p.author.username}`} className="strong plain post-head-name">{nameOf(p.author)}</Link>
          <HumanBadge user={p.author} />
          <span className="tp-handle">@{p.author.username}</span>
          <span className="muted">· {p.draft ? tr("Draft") : timeAgo(p.created_at)}</span>
          {p.pinned && <span className="pin-badge" title={tr("Pinned")}><Icon name="pinFill" size={13} /> {tr("Pinned")}</span>}
          <AdultsOnlyMark p={p} />
        </div>
        {p.tagged.length > 0 && <div className="muted tiny">{tr("with {names}", { names: p.tagged.map((t) => `@${t.username}`).join(", ") })}</div>}
      </div>
      {extra}
      <PostMenu p={p} onDeleted={onDeleted} onChanged={onChanged} />
    </div>
  );
}

function RepostLine({ p }) {
  if (!p.reposted_by) return null;
  return (
    <div className="repost-line">
      <Icon name="repost" size={14} stroke={2.2} />
      {tr("<a>{reposted_by}</a> reposted", { reposted_by: nameOf(p.reposted_by), a: (c) => <Link to={`/${p.reposted_by.username}`} className="plain">{c}</Link> })}
    </div>
  );
}

const interactive = (e) => e.target.closest("a, button, input, textarea, label, video, .poll, .menu, .typed-stamp, .process-strip, .modal-backdrop");

/** Words: a compact, conversational row. Avatar on the left, the words do the talking. */
function TextCard({ a, onDeleted }) {
  const { p } = a;
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const seen = useSeen(p.id, !p.draft);
  const lines = p.caption.split("\n").length;
  const long = p.caption.length > 420 || lines > 9;
  const go = (e) => {
    if (interactive(e) || window.getSelection()?.toString()) return;
    navigate(`/p/${p.id}`);
  };
  return (
    <article ref={seen} className="post-card tp" aria-label={describePost(p)} onClick={go}>
      <RepostLine p={p} />
      <div className="tp-grid">
        <Link to={`/${p.author.username}`} className="tp-avatar" aria-hidden="true" tabIndex={-1} onClick={(e) => e.stopPropagation()}><Avatar user={p.author} size={42} /></Link>
        <div className="tp-main">
          <div className="tp-head">
            <Link to={`/${p.author.username}`} className="tp-name plain">
              <b>{nameOf(p.author)}</b>
              <HumanBadge user={p.author} size={14} />
            </Link>
            <span className="tp-handle">@{p.author.username}</span>
            <span className="tp-dot">·</span>
            <Link to={`/p/${p.id}`} className="tp-time plain" title={new Date(p.created_at).toLocaleString(locale)}>{p.draft ? tr("Draft") : timeAgo(p.created_at)}</Link>
            {p.pinned && <span className="pin-badge" title={tr("Pinned")}><Icon name="pinFill" size={12} /> {tr("Pinned")}</span>}
            <AdultsOnlyMark p={p} />
            <span className="grow" />
            <PostMenu p={p} onDeleted={onDeleted} onChanged={a.setP} />
          </div>
          <CreditRequest p={p} onChanged={a.setP} />
          <AiNotice p={p} onChanged={a.setP} />
          <PromptLine p={p} />
          {p.caption && (
            <div className={long && !open ? "tp-text clamp" : "tp-text"}>
              <RichText text={p.caption} />
            </div>
          )}
          {long && !open && <button className="tp-more" aria-label={tr("Show more of this post")} onClick={(e) => { e.stopPropagation(); setOpen(true); }}>{tr("Show more")}</button>}
          <Poll p={p} onChanged={a.setP} />
          {p.quote_of && <QuoteEmbed p={p} />}
          <CreditsLine p={p} />
          {p.typed_live && <div className="tp-stamp"><TypedStamp p={p} inline /></div>}
          <ActionBar a={a} compact onComment={() => navigate(`/p/${p.id}`)} />
        </div>
      </div>
    </article>
  );
}

/** Long videos: a big thumbnail with its length, then title and channel. Opens the watch page. */
function VideoCard({ a, onDeleted }) {
  const { p } = a;
  const m = p.media[0];
  const [peek, setPeek] = useState(false);
  const dur = (m?.duration_ms || 0) / 1000;
  const seen = dur ? Math.min(1, resumeAt(p.id) / dur) : 0;
  return (
    <article className="post-card vc" aria-label={describePost(p)}>
      <RepostLine p={p} />
      <Link
        to={`/p/${p.id}`}
        className="vc-thumb plain"
        onMouseEnter={() => setPeek(feedPlaysItself())}
        onMouseLeave={() => setPeek(false)}
        aria-label={`${tr("Watch {title}", { title: p.title || tr("video") })}${dur > 0 ? `, ${duration(m.duration_ms)}` : ""}`}
      >
        <img src={m?.thumb_url || ""} alt="" loading="lazy" />
        {peek && m && <video className="vc-peek" src={rightSize(m, true)} muted autoPlay playsInline loop preload="auto" />}
        <span className="vc-play" aria-hidden="true"><Icon name="play" size={26} /></span>
        {dur > 0 && <span className="vc-len">{duration(m.duration_ms)}</span>}
        {seen > 0.02 && <span className="vc-seen"><span style={{ width: `${seen * 100}%` }} /></span>}
      </Link>
      <div className="vc-meta">
        <Link to={`/${p.author.username}`} aria-hidden="true" tabIndex={-1}><Avatar user={p.author} size={38} /></Link>
        <div className="grow">
          <Link to={`/p/${p.id}`} className="plain"><h3 className="vc-title">{p.title || p.caption.slice(0, 90)}</h3></Link>
          <div className="vc-sub">
            <Link to={`/${p.author.username}`} className="plain">{nameOf(p.author)}</Link>
            <HumanBadge user={p.author} size={12} /> @{p.author.username}
          </div>
          <div className="vc-sub">
            {!p.likes_hidden && <>{trn(p.like_count, "{n} like", "{n} likes")} · </>}
            {p.comment_count > 0 && <>{trn(p.comment_count, "{n} comment", "{n} comments")} · </>}
            {p.draft ? tr("Draft") : timeAgo(p.created_at)}
            <AdultsOnlyMark p={p} />
          </div>
        </div>
        <PostMenu p={p} onDeleted={onDeleted} onChanged={a.setP} />
      </div>
      <CreditRequest p={p} onChanged={a.setP} />
      <AiNotice p={p} onChanged={a.setP} />
      <AiEditedNote p={p} />
    </article>
  );
}

/** Photos and shorts: the picture first, edge to edge, words underneath. */
function MediaCard({ a, onDeleted }) {
  const navigate = useNavigate();
  const { p } = a;
  const { user } = useAuth();
  const [heart, setHeart] = useState(false);
  const seen = useSeen(p.id, !p.draft);
  const [expanded, setExpanded] = useState(false);
  const dbl = () => {
    a.likeOnly();
    setHeart(true);
    setTimeout(() => setHeart(false), 800);
  };
  const long = p.caption.length > 140 || p.caption.split("\n").length > 2;
  return (
    <article ref={seen} aria-label={describePost(p)} className={p.kind === "reel" ? "post-card pc pc-short" : "post-card pc"}>
      <RepostLine p={p} />
      <PostHeader p={p} onDeleted={onDeleted} onChanged={a.setP} />
      <CreditRequest p={p} onChanged={a.setP} />
      <AiNotice p={p} onChanged={a.setP} />
      <PromptLine p={p} />
      <div className="media-holder">
        <PostMedia post={p} onDoubleTap={dbl} />
        <ShotStamp p={p} />
        {p.kind === "reel" && <Link to={`/p/${p.id}`} className="pc-short-open plain"><Icon name="reels" size={15} stroke={2.2} /> {tr("Watch in Shorts")}</Link>}
        {heart && <div className="big-heart"><Icon name="heartFill" size={110} stroke={0} /></div>}
      </div>
      <ActionBar a={a} onComment={() => navigate(`/p/${p.id}`)} />
      <div className="post-body">
        {p.likes_hidden && p.author.id !== user?.id ? (p.liked && <div className="muted small">{tr("You liked this")}</div>) : p.like_count > 0 && <div className="pc-likes">{trn(p.like_count, "{n} like", "{n} likes")}</div>}
        {p.caption && (
          <div className={expanded || !long ? "caption" : "caption clamp"}>
            <Link to={`/${p.author.username}`} className="strong plain">{nameOf(p.author)}</Link> <RichText text={p.caption} />
          </div>
        )}
        {long && !expanded && <button className="btn link muted pc-more" onClick={() => setExpanded(true)}>{tr("more|show")}</button>}
        <Poll p={p} onChanged={a.setP} />
        {p.quote_of && <QuoteEmbed p={p} />}
        <CreditsLine p={p} />
        <AiEditedNote p={p} />
        <ProcessStrip p={p} />
        {p.comment_count > 0 && <Link to={`/p/${p.id}`} className="muted plain pc-comments">{trn(p.comment_count, "View 1 comment", "View all {n} comments")}</Link>}
        {p.comments_disabled && <div className="muted tiny">{tr("Comments are off")}</div>}
      </div>
    </article>
  );
}

export default function PostCard({ post, onDeleted }) {
  const a = usePostActions(post);
  if (a.p.kind === "text") return <TextCard a={a} onDeleted={onDeleted} />;
  if (a.p.kind === "video") return <VideoCard a={a} onDeleted={onDeleted} />;
  return <MediaCard a={a} onDeleted={onDeleted} />;
}
