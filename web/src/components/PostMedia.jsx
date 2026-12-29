import { useEffect, useRef, useState } from "react";
import { useOnScreen } from "../lib/hooks";
import { byKeyboard, glide } from "../lib/a11y";
import { feedPlaysItself, useRightSize } from "../lib/data";
import { duration, whenText } from "../lib/format";
import { tr } from "../lib/tr";
import RichText from "./RichText";
import { useSubtitles } from "../lib/subtitles";
import Icon from "./Icon";
import { SubtitlesButton, SubtitleText } from "./Subtitles";
import { usePlayed } from "../lib/views";
import { AltBadge } from "./HumanSignals";
import VideoPlayer from "./VideoPlayer";

/**
 * Plays when on screen, pauses when not, and loads nothing before it's close. Tap toggles sound.
 * Waits for Play when videos shouldn't start by themselves.
 */
export function AutoVideo({ media, postId, index, className, loop = true, controls = false, onEnded, counted }) {
  const ref = useRef(null);
  const [muted, setMuted] = useState(true);
  const [stopped, setStopped] = useState(() => !feedPlaysItself());
  const held = useRef(stopped);
  const [near, setNear] = useState(false);
  const [seen, setSeen] = useState(false);
  // A video that waits for Play has no address yet: Safari fetches it whatever `preload` says.
  const wanted = useRef(false);
  wanted.current ||= near && !(stopped && media.thumb_url);
  const src = useRightSize(media, wanted.current);
  const tapped = useRef(false);
  const line = useSubtitles(ref, { postId, index, media, ready: seen });
  const played = usePlayed(counted && postId);
  const toggle = () => {
    held.current = !stopped;
    setStopped(!stopped);
    tapped.current = stopped;
    if (stopped && src) ref.current.play().catch(() => {});
    else ref.current.pause();
  };
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) setSeen(true);
      if (e.intersectionRatio > 0.6 && !held.current) v.play().catch(() => {});
      else v.pause();
    }, { threshold: [0, 0.6, 1] });
    io.observe(v);
    const ahead = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      setNear(true);
      ahead.disconnect();
    }, { rootMargin: "600px" });
    ahead.observe(v);
    return () => {
      io.disconnect();
      ahead.disconnect();
    };
  }, []);
  // It can be on the screen before it has its address: the first post of a page, or after Play.
  useEffect(() => {
    const v = ref.current;
    if (!src || held.current) return;
    const r = v.getBoundingClientRect();
    const shown = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
    if (tapped.current || (r.height && shown / r.height > 0.6)) v.play().catch(() => {});
  }, [src]);
  return (
    <div className={`video-wrap ${className || ""}`}>
      <video
        ref={ref}
        src={src}
        poster={(near && media.thumb_url) || undefined}
        muted={muted}
        loop={loop}
        playsInline
        preload="metadata"
        controls={controls}
        onEnded={onEnded}
        onTimeUpdate={(e) => played(e.currentTarget)}
        onClick={() => (stopped ? toggle() : setMuted(!muted))}
        aria-label={media.alt || tr("Video")}
      />
      <SubtitleText text={line} />
      {!controls && (
        <>
          <SubtitlesButton media={media} className="mute-btn cc-btn" size={18} />
          <button className="mute-btn play-btn" onClick={toggle} aria-label={stopped ? tr("Play video") : tr("Pause video")}>
            <Icon name={stopped ? "play" : "pause"} size={16} stroke={2} />
          </button>
          <button className="mute-btn" onClick={() => setMuted(!muted)} aria-label={muted ? tr("Unmute") : tr("Mute")}>
            <Icon name={muted ? "mute" : "volume"} size={16} stroke={2} />
          </button>
        </>
      )}
    </div>
  );
}

/** `full`: someone opened the post to look at it, so the photo comes in its full size. */
function Photo({ m, full }) {
  const right = useRightSize(m);
  return <img src={full ? m.url : right} alt={m.alt || tr("Photo without a description")} loading="lazy" draggable={false} />;
}

function Item({ m, postId, index, counted, full }) {
  if (m.media_type === "video") return <AutoVideo media={m} postId={postId} index={index} counted={counted} />;
  return <Photo m={m} full={full} />;
}

export default function PostMedia({ post, onDoubleTap, playerProps, full }) {
  const [i, setI] = useState(0);
  const track = useRef(null);
  const last = useRef(0);
  const tap = () => {
    const now = Date.now();
    if (now - last.current < 300) onDoubleTap?.();
    last.current = now;
  };
  if (post.kind === "video") {
    return <VideoPlayer media={post.media[0]} postId={post.id} title={post.title} by={post.author.display_name || post.author.username} {...playerProps} />;
  }
  if (post.kind === "text") {
    return (
      <div className="text-post" onClick={tap}>
        <p><RichText text={post.caption} /></p>
      </div>
    );
  }
  const media = post.media;
  const ratio = media[0]?.width && media[0]?.height ? Math.min(Math.max(media[0].height / media[0].width, 0.8), 1.25) : 1;
  // Swipe (or trackpad-scroll) between photos; snap points keep each one centred.
  const onScroll = () => {
    const el = track.current;
    if (el) setI(Math.round(el.scrollLeft / Math.max(1, el.clientWidth)));
  };
  const goTo = (k, e) => {
    e?.stopPropagation();
    const el = track.current;
    // At the first and last photo the arrow that was pressed goes away.
    if (e && byKeyboard()) el?.focus({ preventScroll: true });
    if (el) el.scrollTo({ left: k * el.clientWidth, behavior: glide() });
  };
  const onKey = (e) => {
    if (e.key === "ArrowRight" && i < media.length - 1) { e.preventDefault(); goTo(i + 1); }
    if (e.key === "ArrowLeft" && i > 0) { e.preventDefault(); goTo(i - 1); }
  };
  return (
    <div className="pm">
      <div
        className={post.kind === "reel" ? "post-media reel" : "post-media"}
        style={post.kind === "reel" ? undefined : { aspectRatio: `1 / ${ratio}` }}
        onClick={tap}
      >
        <div className="pm-track" ref={track} onScroll={media.length > 1 ? onScroll : undefined} tabIndex={media.length > 1 ? 0 : undefined} onKeyDown={media.length > 1 ? onKey : undefined} role={media.length > 1 ? "group" : undefined} aria-label={media.length > 1 ? tr("Photo {i} of {n}", { i: i + 1, n: media.length }) : undefined}>
          {media.map((m, k) => (
            <div className="slide" key={m.id}><Item m={m} postId={post.id} index={k} full={full} counted={post.kind === "reel" && !post.draft} /><AltBadge m={m} /></div>
          ))}
        </div>
        {media.length > 1 && (
          <>
            {i > 0 && <button className="nav-arrow left" onClick={(e) => goTo(i - 1, e)} aria-label={tr("Previous photo")}><Icon name="back" size={16} stroke={2.4} /></button>}
            {i < media.length - 1 && <button className="nav-arrow right" onClick={(e) => goTo(i + 1, e)} aria-label={tr("Next photo")}><Icon name="forward" size={16} stroke={2.4} /></button>}
            <div className="counter">{i + 1}/{media.length}</div>
          </>
        )}
      </div>
      {media.length > 1 && (
        <div className="pm-dots" aria-hidden="true">{media.map((m, k) => <span key={m.id} className={k === i ? "dot on" : "dot"} />)}</div>
      )}
    </div>
  );
}

export function Thumb({ post }) {
  const m = post.media[0];
  const icon = post.kind === "reel" ? "reels" : post.kind === "carousel" ? "grid" : null;
  const len = (post.kind === "video" || post.kind === "reel") && m?.duration_ms ? duration(m.duration_ms) : null;
  const ref = useOnScreen(() => {}, { once: true });
  return (
    <div className="thumb" ref={ref}>
      {post.kind === "text" ? (
        <div className="thumb-text">{post.caption.length > 140 ? `${post.caption.slice(0, 140).trimEnd()}…` : post.caption}</div>
      ) : (
        <img src={m?.thumb_url || m?.url} alt="" loading="lazy" />
      )}
      {post.pinned ? (
        <span className="thumb-icon" title={tr("Pinned")}><Icon name="pinFill" size={18} stroke={2} /></span>
      ) : (
        icon && <span className="thumb-icon"><Icon name={icon} size={20} stroke={2} /></span>
      )}
      {post.draft && <span className="thumb-draft">{post.publish_at ? whenText(post.publish_at) : tr("Draft")}</span>}
      {len && <span className="thumb-len">{len}</span>}
      <div className="thumb-hover">{!post.likes_hidden && <span><Icon name="heartFill" size={20} /> {post.like_count}</span>}<span><Icon name="comment" size={20} /> {post.comment_count}</span></div>
    </div>
  );
}
