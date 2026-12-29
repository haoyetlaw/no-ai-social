import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { count, timeAgo, whenText } from "../lib/format";
import { useAuth } from "../lib/auth";
import { useGoBack, useTitle } from "../lib/nav";
import { retryable } from "../lib/sending";
import { locale, tr, trn } from "../lib/tr";
import NotFound from "./NotFound";
import LoadError from "../components/LoadError";
import Comments from "../components/Comments";
import PostMedia from "../components/PostMedia";
import { ActionBar, AiNotice, PostHeader, PostMenu, usePostActions } from "../components/PostCard";
import HumanBadge from "../components/HumanBadge";
import { useFollow } from "../components/useFollow";
import { ShortsFeed } from "./Reels";
import { AiEditedNote } from "../components/Proof";
import { ProcessStrip, ShotStamp } from "../components/Provenance";
import { CreditRequest, CreditsLine } from "../components/Credits";
import RichText from "../components/RichText";
import Avatar from "../components/Avatar";
import Modal from "../components/Modal";
import UserRow from "../components/UserRow";
import Icon from "../components/Icon";
import MoreBelow from "../components/MoreBelow";
import { VideoCard } from "./Explore";
import { ScheduleModal } from "../components/Schedule";
import { SeriesLine, SeriesParts, useSeries } from "../components/Series";
import { useSeen } from "../lib/views";
import { VideoTimes } from "../lib/times";
import { onForget } from "../lib/cache";
import { AdultsOnlyMark } from "../components/Safety";
import { Poll, PromptLine, QuoteEmbed, QuotesLink, TypedStamp } from "../components/HumanSignals";
import { PostSkeleton } from "../components/Skeleton";

/** How long to wait before looking again once a scheduled post is due: they go out every few seconds. */
const DUE_AGAIN = 6000;

function DraftBar({ p, onPublished: onChanged }) {
  const [busy, setBusy] = useState(false);
  const [timing, setTiming] = useState(false);
  // Still here when it goes out: show the published post.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => {
    if (!p.publish_at) return;
    let timer = 0;
    const wait = (ms) => (timer = setTimeout(look, ms));
    const look = () => api(`/posts/${p.id}`).then((now) => (now.draft && now.publish_at ? wait(DUE_AGAIN) : changed.current(now)), () => {});
    const left = new Date(p.publish_at) - Date.now();
    if (left < 86400000) wait(Math.max(0, left) + DUE_AGAIN);
    return () => clearTimeout(timer);
  }, [p.id, p.publish_at]);
  const [error, setError] = useState("");
  const publish = async () => {
    setBusy(true);
    setError("");
    try {
      onChanged(await api(`/posts/${p.id}/publish`, { method: "POST" }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="draft-bar">
      <Icon name={p.publish_at ? "clock" : "lock"} size={18} />
      <div className="grow">
        <div className="strong small">{p.publish_at ? tr("Scheduled for {when}", { when: whenText(p.publish_at) }) : tr("Draft")}</div>
        <div className="muted tiny">{p.publish_at ? tr("It goes out by itself. Until then only you can see it.") : tr("Only you can see this. Publish it to share it with your followers.")}</div>
        {error && <div role="alert" className="error tiny">{error}</div>}
      </div>
      <div className="row gap">
        <button className="btn small" onClick={() => setTiming(true)} disabled={busy}>{p.publish_at ? tr("Change") : tr("Schedule|verb")}</button>
        <button className="btn primary small" onClick={publish} disabled={busy}>{busy ? tr("Publishing…") : p.publish_at ? tr("Publish now") : tr("Publish")}</button>
      </div>
      {timing && <ScheduleModal p={p} onClose={() => setTiming(false)} onSaved={onChanged} />}
    </div>
  );
}

/** After deleting the post you're looking at: go back, and return here on Undo. */
function useLeaveDeleted() {
  const goBack = useGoBack();
  const navigate = useNavigate();
  return (id) => {
    goBack();
    return () => navigate(`/p/${id}`);
  };
}

function Detail({ post, link }) {
  const leave = useLeaveDeleted();
  const a = usePostActions(post);
  const { p } = a;
  const [likers, setLikers] = useState(null);
  const seen = useSeen(p.id, !p.draft);
  return (
    <div ref={seen} className={p.kind === "text" ? "post-detail text" : "post-detail"}>
      <div className="detail-media"><PostMedia post={p} full onDoubleTap={a.likeOnly} /><ShotStamp p={p} /><TypedStamp p={p} /></div>
      <div className="detail-side">
        <PostHeader p={p} onDeleted={leave} onChanged={a.setP} />
        {p.draft && <DraftBar p={p} onPublished={a.setP} />}
        <CreditRequest p={p} onChanged={a.setP} />
        <AiNotice p={p} onChanged={a.setP} />
        <div className="detail-scroll">
          <PromptLine p={p} />
          <Poll p={p} onChanged={a.setP} />
          <QuoteEmbed p={p} />
          <CreditsLine p={p} />
          <AiEditedNote p={p} />
          <ProcessStrip p={p} />
          {p.kind !== "text" && p.caption && (
            <div className="comment">
              <Avatar user={p.author} size={30} />
              <div><Link to={`/${p.author.username}`} className="strong plain">{p.author.username}</Link> <RichText text={p.caption} />
                <div className="muted tiny">{timeAgo(p.created_at)}</div></div>
            </div>
          )}
          {!p.draft && <Comments post={p} link={link} onCountChange={(d) => a.setP({ ...p, comment_count: p.comment_count + d })} />}
        </div>
        {!p.draft && (
          <>
            <ActionBar a={a} onComment={() => document.querySelector(".composer textarea")?.focus()} />
            <div className="post-body">
              <button className="btn link strong" onClick={() => p.like_count && api(`/posts/${p.id}/likes`).then(setLikers)}>{trn(p.like_count, "{n} like", "{n} likes")}</button>
              <div className="muted tiny">{new Date(p.created_at).toLocaleString(locale)}{p.repost_count ? ` · ${trn(p.repost_count, "{n} repost", "{n} reposts")}` : ""}{p.share_count ? ` · ${trn(p.share_count, "{n} share", "{n} shares")}` : ""}</div>
              <QuotesLink p={p} />
            </div>
          </>
        )}
      </div>
      {likers && (
        <Modal title={tr("Likes")} onClose={() => setLikers(null)}>
          {likers.map((u) => <UserRow key={u.id} user={u} onClick={() => setLikers(null)} />)}
        </Modal>
      )}
    </div>
  );
}

// The videos opened since the app was, latest last. Without this, two popular ones would keep leading to each other.
let watched = [];
onForget(() => (watched = []));

/** "Up next": other long videos, beside the player. Those already opened come last, the longest ago first. */
function useUpNext(exclude) {
  const [list, setList] = useState(null);
  useEffect(() => {
    watched = [...watched.filter((id) => id !== exclude), exclude];
    const when = (p) => watched.indexOf(p.id);
    api("/explore?type=videos").then((r) => setList(r.items.filter((p) => p.id !== exclude).sort((x, y) => when(x) - when(y)).slice(0, 10))).catch(() => setList([]));
  }, [exclude]);
  return list;
}

function UpNext({ list, series }) {
  if (!list?.length && !series) return null;
  return (
    <aside className="up-next">
      <SeriesParts s={series} />
      {list?.length > 0 && <div className="section-label">{tr("Up next")}</div>}
      {list?.map((p) => <VideoCard key={p.id} p={p} from={{ type: "explore", kind: "videos" }} />)}
    </aside>
  );
}

/** The channel line under a video: who made it, how many follow them, and a follow button. */
function Channel({ p }) {
  const { user } = useAuth();
  const own = p.author.id === user?.id;
  const [status, follow, profile] = useFollow(p.author.username, true);
  return (
    <div className="watch-channel">
      <Link to={`/${p.author.username}`} aria-hidden="true" tabIndex={-1}><Avatar user={p.author} size={42} /></Link>
      <div className="watch-channel-name">
        <Link to={`/${p.author.username}`} className="plain strong">{p.author.display_name || p.author.username}<HumanBadge user={p.author} size={14} /></Link>
        <div className="muted tiny">{profile ? trn(profile.followers_count, "{n} follower", "{n} followers") : `@${p.author.username}`}</div>
      </div>
      {!own && status && (
        <button className={status === "none" ? "btn primary watch-follow" : "btn watch-follow"} onClick={follow}>
          {status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : tr("Follow")}
        </button>
      )}
    </div>
  );
}

/** Long videos get a watch page: the player, then title, channel, actions and the conversation. */
function Watch({ post, link }) {
  const leave = useLeaveDeleted();
  const a = usePostActions(post);
  const { p } = a;
  const [more, setMore] = useState(false);
  const [theater, setTheater] = useState(() => localStorage.getItem("human:theater") === "1");
  const list = useUpNext(p.id);
  const series = useSeries(p.id);
  const setT = (on) => {
    setTheater(on);
    try { localStorage.setItem("human:theater", on ? "1" : "0"); } catch { /* private mode */ }
  };
  const go = useRef(null);
  const times = useMemo(() => ({ length: (p.media[0]?.duration_ms || 0) / 1000, go: (t) => go.current?.(t) }), [p.media]);
  const longDesc = p.caption.length > 220 || p.caption.split("\n").length > 3;
  return (
    <VideoTimes value={times}>
      <div className={theater ? "watch theater" : "watch"}>
        <div className="watch-player">
          <PostMedia post={p} playerProps={{ go, theater, onTheater: setT, next: series === undefined ? undefined : series?.next || list?.[0] }} />
        </div>
        <div className="watch-main">
          <h1 className="watch-title">{p.title}</h1>
          <SeriesLine s={series} />
          <div className="watch-bar">
            <Channel p={p} />
            <div className="watch-actions">
              {!p.draft && <ActionBar a={a} pills onComment={() => document.querySelector(".watch-comments .composer textarea")?.focus()} />}
              <PostMenu p={p} onDeleted={leave} onChanged={a.setP} />
            </div>
          </div>
          {p.draft && <DraftBar p={p} onPublished={a.setP} />}
          <CreditRequest p={p} onChanged={a.setP} />
          <AiNotice p={p} onChanged={a.setP} />
          <div className={more || !longDesc ? "watch-desc open" : "watch-desc"} onClick={() => setMore(true)}>
            <div className="watch-stats">
              {!p.likes_hidden && <span>{trn(p.like_count, "{n} like", "{n} likes")}</span>}
              <span title={new Date(p.created_at).toLocaleString(locale)}>{new Date(p.created_at).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" })}</span>
              <AdultsOnlyMark p={p} />
            </div>
            {p.caption && <div className="watch-caption"><RichText text={p.caption} /></div>}
            <CreditsLine p={p} />
            <AiEditedNote p={p} />
            <ProcessStrip p={p} />
            {longDesc && (more
              ? <button className="btn link small" onClick={(e) => { e.stopPropagation(); setMore(false); }}>{tr("Show less")}</button>
              : <button className="btn link small">{tr("…more")}</button>)}
          </div>
          {!p.draft && (
            <div className="watch-comments">
              <h2>{trn(p.comment_count, "{n} comment", "{n} comments")}</h2>
              <Comments post={p} link={link} onCountChange={(d) => a.setP({ ...p, comment_count: p.comment_count + d })} />
            </div>
          )}
        </div>
        <UpNext list={list} series={series} />
      </div>
    </VideoTimes>
  );
}

/** A words post on its own: the words big, the details under, then the replies. */
function TextDetail({ post, link }) {
  const goBack = useGoBack();
  const leave = useLeaveDeleted();
  const a = usePostActions(post);
  const { p } = a;
  const [likers, setLikers] = useState(null);
  const when = new Date(p.created_at);
  const seen = useSeen(p.id, !p.draft);
  return (
    <div className="tp-detail">
      <div className="tp-detail-top">
        <button className="icon-btn" onClick={goBack} aria-label={tr("Back")}><Icon name="back" size={22} /></button>
        <b>{tr("Post")}</b>
      </div>
      <article ref={seen} className="tp-focus">
        <div className="tp-focus-head">
          <Link to={`/${p.author.username}`} aria-hidden="true" tabIndex={-1}><Avatar user={p.author} size={46} /></Link>
          <div className="grow">
            <Link to={`/${p.author.username}`} className="plain tp-name"><b>{p.author.display_name || p.author.username}</b><HumanBadge user={p.author} size={15} /></Link>
            <div className="tp-handle">@{p.author.username}</div>
          </div>
          <PostMenu p={p} onDeleted={leave} onChanged={a.setP} />
        </div>
        {p.draft && <DraftBar p={p} onPublished={a.setP} />}
        <CreditRequest p={p} onChanged={a.setP} />
        <AiNotice p={p} onChanged={a.setP} />
        <PromptLine p={p} />
        {p.caption && <div className="tp-focus-text"><RichText text={p.caption} /></div>}
        <Poll p={p} onChanged={a.setP} />
        <QuoteEmbed p={p} />
        <CreditsLine p={p} />
        {p.typed_live && <div className="tp-stamp"><TypedStamp p={p} inline /></div>}
        <div className="tp-when">
          <time dateTime={p.created_at}>{when.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })} · {when.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" })}</time> <AdultsOnlyMark p={p} />
        </div>
        {!p.draft && (p.like_count > 0 || p.repost_count > 0 || p.quote_count > 0) && (
          <div className="tp-stats">
            {p.repost_count > 0 && <span><b>{count(p.repost_count)}</b> {p.repost_count === 1 ? tr("Repost") : tr("Reposts")}</span>}
            <QuotesLink p={p} />
            {p.like_count > 0 && !p.likes_hidden && (
              <button className="btn link" onClick={() => api(`/posts/${p.id}/likes`).then(setLikers)}><b>{count(p.like_count)}</b> {p.like_count === 1 ? tr("Like") : tr("Likes")}</button>
            )}
          </div>
        )}
        {!p.draft && <ActionBar a={a} compact onComment={() => document.querySelector(".tp-replies .composer textarea")?.focus()} />}
      </article>
      {!p.draft && (
        <div className="tp-replies">
          <Comments post={p} link={link} onCountChange={(d) => a.setP({ ...p, comment_count: p.comment_count + d })} />
        </div>
      )}
      {likers && (
        <Modal title={tr("Likes")} onClose={() => setLikers(null)}>
          {likers.map((u) => <UserRow key={u.id} user={u} onClick={() => setLikers(null)} />)}
        </Modal>
      )}
    </div>
  );
}

export default function PostPage() {
  const { id } = useParams();
  const from = useLocation().state?.from;
  // A link to one comment, such as from a notification.
  const link = useSearchParams()[0].get("c");
  const [post, setPost] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => {
    setPost(null);
    setError(null);
    let live = true;
    api(`/posts/${id}`).then((p) => live && setPost(p)).catch((e) => live && setError(e));
    return () => { live = false; };
  }, [id]);
  useEffect(load, [load]);
  useTitle(post && (post.title || `${post.author.display_name || post.author.username}${post.caption ? `: ${post.caption.slice(0, 60)}` : ""}`));
  if (error && retryable(error)) return <div className="page narrow"><LoadError message={error.message} onRetry={load} /></div>;
  if (error) return <NotFound title={tr("This post isn't here")} text={error.status === 403 ? error.message : tr("The link may be broken, or the post may have been removed.")} />;
  if (!post) return <div className="page narrow"><PostSkeleton /></div>;
  if (post.kind === "reel" && !post.draft) return <ShortsFeed key={post.id} first={post} link={link} />;
  return (
    <div className={post.kind === "video" ? "page wide-page" : post.kind === "text" ? "page narrow-page" : "page"}>
      {post.kind !== "video" && <h1 className="sr-only">{tr("Post by {name}", { name: post.author.display_name || post.author.username })}</h1>}
      {post.kind === "video" ? <Watch key={post.id} post={post} link={link} /> : post.kind === "text" ? <TextDetail key={post.id} post={post} link={link} /> : <Detail key={post.id} post={post} link={link} />}
      {!post.draft && <MoreBelow key={`more-${post.id}`} from={from} exclude={post.id} />}
    </div>
  );
}
