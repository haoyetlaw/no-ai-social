import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useNavigationType } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { usePaged, useOnScreen } from "../lib/hooks";
import { timeAgo, nameOf } from "../lib/format";
import AdCard from "../components/AdCard";
import Avatar from "../components/Avatar";
import Comments from "../components/Comments";
import HumanBadge from "../components/HumanBadge";
import { AdultsOnlyMark } from "../components/Safety";
import Icon from "../components/Icon";
import Menu from "../components/Menu";
import ReportModal from "../components/ReportModal";
import RichText from "../components/RichText";
import { ActionBar, copyLink, usePostActions } from "../components/PostCard";
import { CreditsLine } from "../components/Credits";
import { useFollow } from "../components/useFollow";
import { signedIn } from "../lib/join";
import { useDialog } from "../lib/layers";
import { access, announce, glide, playsItself, setAccess } from "../lib/a11y";
import { tr, trn } from "../lib/tr";
import LoadError from "../components/LoadError";
import { SubtitlesButton, SubtitleText } from "../components/Subtitles";
import { useSubtitles } from "../lib/subtitles";
import { usePlayed } from "../lib/views";
import { useRightSize, useUsesLess } from "../lib/data";
import { keptRaw } from "../lib/cache";
import { FAST, useHoldFast } from "../lib/useHoldFast";

/*
 * Shorts: one vertical video per screen, swipe or scroll to move on.
 * The video plays while it fills the screen; sound stays on once you turn it on.
 */

const BREATH_EVERY = 20;
const SOUND_KEY = "human:shorts-sound";

const fmtS = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * `ahead`: this one may load before it's watched. `poster`: its picture may. What has loaded stays
 * while it's `close`, so going back to it is instant.
 */
function Short({ post, active, ahead, poster, close, muted, setMuted, idx, onActive, onPlays, link }) {
  const a = usePostActions(post);
  const { p } = a;
  const { user } = useAuth();
  const navigate = useNavigate();
  const section = useRef(null);
  const video = useRef(null);
  const bar = useRef(null);
  const tapTimer = useRef(0);
  const lastTap = useRef(0);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState(0);
  const [scrub, setScrub] = useState(null);
  const [hearts, setHearts] = useState([]);
  const [comments, setComments] = useState(!!link);
  const [more, setMore] = useState(false);
  const [reporting, setReporting] = useState(false);
  const own = p.author.id === user?.id;
  const [follow, doFollow] = useFollow(p.author.username, active && !own);
  const m = p.media[0];
  const loaded = useRef(false);
  loaded.current = active || ahead || (loaded.current && close);
  const src = useRightSize(m, loaded.current);
  const [waiting, setWaiting] = useState(true);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const away = useRef(false); // stopped only because the app left the screen
  const { fast, hold, wasHeld } = useHoldFast(video);
  const played = usePlayed(p.id);
  const line = useSubtitles(video, { postId: p.id, media: m, ready: active });

  useEffect(() => {
    if (link) setComments(true);
  }, [link]);

  // Tell the feed which short fills the screen.
  useEffect(() => {
    const el = section.current;
    const io = new IntersectionObserver(([e]) => e.intersectionRatio >= 0.6 && onActive(idx), { threshold: [0, 0.6, 1] });
    io.observe(el);
    return () => io.disconnect();
  }, [idx, onActive]);

  const start = useCallback(() => {
    const v = video.current;
    setPaused(false);
    v.play().catch((e) => {
      // Swiping on before it could start also ends up here. That's no reason to turn the sound off.
      if (e.name !== "NotAllowedError") return;
      // No sound allowed until the person taps: retry muted.
      setMuted(true);
      v.muted = true;
      v.play().catch((again) => again.name === "NotAllowedError" && setPaused(true));
    });
  }, [setMuted]);

  // Its address may have run out, so it's asked for again.
  const { setP } = a;
  const latest = useRef(p);
  const stopped = useRef(paused);
  useEffect(() => {
    latest.current = p;
    stopped.current = paused;
  });
  // When that's by itself (nobody `asked`), it only plays if it would have.
  const askedFor = useRef(false);
  const retry = useCallback(async (asked) => {
    askedFor.current = asked === true;
    setFailed(false);
    setWaiting(true);
    const now = await api(`/posts/${latest.current.id}`).catch(() => null);
    if (now) setP({ ...latest.current, media: now.media });
    setTries((n) => n + 1);
  }, [setP]);
  const again = useRef(retry);
  useEffect(() => {
    again.current = retry;
  });
  useEffect(() => {
    if (!tries) return;
    video.current.load();
    if (section.current.classList.contains("is-active") && (askedFor.current || !stopped.current)) start();
  }, [tries, start]);
  useEffect(() => {
    if (!failed || !active) return;
    const back = () => again.current();
    window.addEventListener("online", back);
    return () => window.removeEventListener("online", back);
  }, [failed, active]);

  // It doesn't play on where nobody can see it, and carries on when they're back.
  useEffect(() => {
    if (!active) return;
    const look = () => {
      const v = video.current;
      if (document.hidden) {
        away.current = !v.paused;
        v.pause();
      } else if (away.current) {
        away.current = false;
        start();
      }
    };
    document.addEventListener("visibilitychange", look);
    return () => {
      away.current = false;
      document.removeEventListener("visibilitychange", look);
    };
  }, [active, start]);

  // Play the active one from the top; pause and rewind the rest.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    if (active) {
      if (v.error) again.current(); // it failed while it was only being fetched ahead
      if (!playsItself()) return setPaused(true);
      start();
    } else {
      v.pause();
      if (v.currentTime > 0) v.currentTime = 0;
      setProgress(0);
      setComments(false);
      setMore(false);
    }
  }, [active, start]);

  const togglePause = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) { v.play().catch(() => {}); setPaused(false); } else { v.pause(); setPaused(true); }
  }, []);

  // The feed calls these for the space and L keys.
  useEffect(() => {
    if (!active) return;
    const el = section.current;
    el.togglePause = togglePause;
    el.like = a.like;
    return () => { delete el.togglePause; delete el.like; };
  }, [active, togglePause, a.like]);

  const onTap = (e) => {
    if (wasHeld()) return;
    const now = Date.now();
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (now - lastTap.current < 280) {
      clearTimeout(tapTimer.current);
      a.likeOnly();
      const id = now;
      setHearts((h) => [...h, { id, x, y, r: Math.round(Math.random() * 30 - 15) }]);
      setTimeout(() => setHearts((h) => h.filter((k) => k.id !== id)), 900);
      lastTap.current = 0;
      return;
    }
    lastTap.current = now;
    tapTimer.current = setTimeout(togglePause, 280);
  };

  const scrubAt = (clientX) => {
    const r = bar.current.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  };
  const onBarDown = (e) => {
    e.stopPropagation();
    bar.current.setPointerCapture?.(e.pointerId);
    setScrub(scrubAt(e.clientX));
  };
  const onBarMove = (e) => {
    if (scrub == null) return;
    const f = scrubAt(e.clientX);
    setScrub(f);
    // The picture follows the finger, as fast as the video can.
    const v = video.current;
    if (v?.duration && !v.seeking) v.currentTime = f * v.duration;
  };
  const onBarUp = (e) => {
    if (scrub == null) return;
    const v = video.current;
    const f = scrubAt(e.clientX);
    if (v?.duration) v.currentTime = f * v.duration;
    setProgress(f);
    setScrub(null);
  };

  const dur = (m?.duration_ms || 0) / 1000;
  const shown = scrub ?? progress;
  const long = p.caption.length > 90 || p.caption.split("\n").length > 2;

  return (
    <section ref={section} className={`short${active ? " is-active" : ""}`} data-idx={idx} aria-label={`${tr("Short by {name}", { name: p.author.username })}${p.caption ? `: ${p.caption.slice(0, 60)}` : ""}`}>
      <div className="short-stage">
        <video
          ref={video}
          className={m.width && m.height && m.width / m.height > 0.7 ? "short-video contain" : "short-video"}
          src={src}
          poster={((poster || loaded.current) && m.thumb_url) || undefined}
          muted={muted}
          loop
          playsInline
          preload={active ? "auto" : src ? "metadata" : "none"}
          aria-label={m.alt || tr("Short")}
          onWaiting={() => setWaiting(true)}
          onPlaying={() => { setWaiting(false); setFailed(false); if (active) onPlays(idx); }}
          onPlay={(e) => active && setPaused(e.currentTarget.paused)}
          onPause={(e) => active && setPaused(e.currentTarget.paused)}
          onCanPlay={() => { setWaiting(false); if (active) onPlays(idx); }}
          onError={() => { setFailed(true); if (active) onPlays(idx); }}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            if (v.duration) setProgress(v.currentTime / v.duration);
            played(v);
          }}
        />
        <div className="short-tap" onClick={onTap} {...hold} />
        {fast && <div className="fast-mark" aria-hidden="true">{FAST}×</div>}
        {failed && active && (
          <div className="short-failed" role="alert">
            <span>{tr("This video couldn't be played.")}</span>
            <button className="vp-pill" onClick={() => retry(true)}><Icon name="replay" size={16} /> {tr("Try again")}</button>
          </div>
        )}
        {waiting && active && !paused && !failed && <div className="short-wait" role="img" aria-label={tr("Loading")}><span className="spinner" /></div>}
        {paused && active && !failed && <div className="short-paused" aria-hidden="true"><Icon name="play" size={56} /></div>}
        {hearts.map((h) => (
          <span key={h.id} className="short-heart" style={{ left: h.x, top: h.y, "--r": `${h.r}deg` }} aria-hidden="true"><Icon name="heartFill" size={96} /></span>
        ))}

        <div className="short-top">
          <span className="short-label">{tr("Shorts")}</span>
          <span className="grow" />
          <button className="short-sound" onClick={togglePause} aria-label={paused ? tr("Play") : tr("Pause")} tabIndex={active ? 0 : -1}>
            <Icon name={paused ? "play" : "pause"} size={18} stroke={2} />
          </button>
          <SubtitlesButton media={m} className="short-sound" size={20} tabIndex={active ? 0 : -1} />
          <button className="short-sound" onClick={() => setMuted(!muted)} aria-label={muted ? tr("Turn sound on") : tr("Turn sound off")}>
            <Icon name={muted ? "mute" : "volume"} size={18} stroke={2} />
          </button>
        </div>

        <div className={more ? "short-info open" : "short-info"}>
          {!more && <SubtitleText text={line} />}
          <div className="short-author">
            <Link to={`/${p.author.username}`} className="plain short-name">
              <b>{nameOf(p.author)}</b>
              <HumanBadge user={p.author} size={14} />
            </Link>
            <span className="short-when">· {timeAgo(p.created_at)}<AdultsOnlyMark p={p} /></span>
            {!own && follow === "none" && <button className="short-follow" onClick={doFollow}>{tr("Follow")}</button>}
          </div>
          {p.caption && (
            <div className="short-caption" onClick={() => long && setMore(!more)}>
              <RichText text={p.caption} />
            </div>
          )}
          {long && <button className="short-more" onClick={() => setMore(!more)}>{more ? tr("less|show") : tr("more|show")}</button>}
          {more && <CreditsLine p={p} />}
        </div>

        <div
          ref={bar}
          className={scrub != null ? "short-progress drag" : "short-progress"}
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={onBarUp}
          onPointerCancel={() => setScrub(null)}
          role="slider"
          tabIndex={active ? 0 : -1}
          onKeyDown={(e) => {
            const v = video.current;
            const to = v?.duration && { ArrowRight: v.currentTime + 5, ArrowLeft: v.currentTime - 5, Home: 0, End: v.duration }[e.key];
            if (typeof to !== "number") return;
            e.preventDefault();
            v.currentTime = Math.max(0, Math.min(v.duration - 0.1, to));
          }}
          aria-label={tr("Seek")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(shown * 100)}
          aria-valuetext={tr("{time} of {total}", { time: fmtS(shown * dur), total: fmtS(dur) })}
        >
          <div className="short-progress-fill" style={{ width: `${shown * 100}%` }} />
          {scrub != null && dur > 0 && <span className="short-scrub-time">{fmtS(scrub * dur)} / {fmtS(dur)}</span>}
        </div>
      </div>

      <div className="short-rail">
        <div className="short-avatar">
          <Link to={`/${p.author.username}`} aria-label={tr("{name}'s profile", { name: p.author.username })}><Avatar user={p.author} size={46} /></Link>
          {!own && follow === "none" && (
            <button className="short-plus" onClick={doFollow} aria-label={tr("Follow {name}", { name: p.author.username })}><Icon name="plus" size={14} stroke={3} /></button>
          )}
        </div>
        <ActionBar a={a} vertical onComment={() => setComments(true)} />
        <Menu
          label={tr("More")}
          triggerClass="act"
          trigger={<span className="act-icon"><Icon name="more" size={26} /></span>}
          items={[
            { label: tr("Open post"), onClick: () => navigate(`/p/${p.id}`) },
            { label: tr("Copy link"), onClick: () => copyLink(p) },
            !own && { label: tr("Report"), danger: true, onClick: () => signedIn(tr("report posts")) && setReporting(true) },
          ]}
        />
      </div>

      {comments && <CommentSheet p={p} link={link} onClose={() => setComments(false)} onCountChange={(d) => a.setP({ ...p, comment_count: p.comment_count + d })} />}
      {reporting && <ReportModal who={p.author} targetType="post" targetId={p.id} onClose={() => setReporting(false)} />}
    </section>
  );
}

function CommentSheet({ p, link, onClose, onCountChange }) {
  const box = useDialog(onClose);
  return createPortal(
    <div className="short-sheet-wrap" onMouseDown={onClose}>
      <aside className="short-sheet" ref={box} tabIndex={-1} role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()} aria-label={tr("Comments")}>
        <div className="short-sheet-head">
          <b>{trn(p.comment_count, "{n} comment", "{n} comments")}</b>
          <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={20} /></button>
        </div>
        <div className="short-sheet-body">
          <Comments post={p} link={link} onCountChange={onCountChange} />
        </div>
      </aside>
    </div>,
    document.body
  );
}

function useActiveWhenShown(idx, onActive) {
  const ref = useRef(null);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => e.intersectionRatio >= 0.6 && onActive(idx), { threshold: [0, 0.6] });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [idx, onActive]);
  return ref;
}

/** Every 20 shorts, a pause. "Keep watching" unlocks after a few slow breaths' worth of seconds. */
function Breath({ watched, idx, active, onActive, onNext }) {
  const ref = useActiveWhenShown(idx, onActive);
  const [wait, setWait] = useState(6);
  useEffect(() => {
    if (wait <= 0 || !active) return; // the count starts once you get here
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait, active]);
  return (
    <section ref={ref} className="short" data-idx={idx} aria-label={tr("Take a breath")}>
      <div className="short-stage breath-stage">
        <div className="breath">
          <div>
            <div className="circle" aria-hidden="true" />
            <h2>{tr("Take a breath")}</h2>
            <p>{tr("You've watched {watched} shorts. Breathe in as the circle grows, out as it shrinks.", { watched })}</p>
            <div className="row gap center">
              <Link className="btn" to="/">{tr("Back to my feed")}</Link>
              <button className="btn" disabled={wait > 0} onClick={onNext}>{wait > 0 ? tr("Keep watching ({wait})", { wait }) : tr("Keep watching")}</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function AdShort({ ad, idx, onActive }) {
  const ref = useActiveWhenShown(idx, onActive);
  return <section ref={ref} className="short" data-idx={idx} aria-label={tr("Ad from {advertiser}", { advertiser: ad.advertiser })}><div className="short-stage ad-stage"><AdCard ad={ad} variant="reel" /></div></section>;
}

/** The rest of the list couldn't be loaded. */
function MoreFailed({ message, onRetry, idx, onActive }) {
  const ref = useActiveWhenShown(idx, onActive);
  return <section ref={ref} className="short" data-idx={idx} aria-label={message}><LoadError message={message} onRetry={onRetry} /></section>;
}

/** The vertical feed. `first` puts one short at the top (when opened from a link), and `link` opens a comment on it. */
export function ShortsFeed({ first, link }) {
  // Coming back from a profile or a post finds the same shorts, at the one that was on. A fresh visit starts anew.
  const [back] = useState(useNavigationType() === "POP");
  const keep = `shorts:${first?.id || ""}`;
  const feed = usePaged(async (offset) => {
    const r = await api(`/reels?offset=${offset || 0}`);
    return { items: r.items, next: r.next_offset };
  }, [], { keep, restore: back });
  const box = useRef(null);
  // The next ones wait until this one plays, or on a slow connection they'd all crawl along together.
  const [plays, setPlays] = useState(-1);
  const less = useUsesLess();
  const [muted, setMutedState] = useState(() => sessionStorage.getItem(SOUND_KEY) !== "on");
  const setMuted = useCallback((m) => {
    setMutedState(m);
    try { sessionStorage.setItem(SOUND_KEY, m ? "off" : "on"); } catch { /* private mode */ }
  }, []);

  const rows = useMemo(() => {
    const out = [];
    let n = 0;
    const items = first ? [{ type: "post", post: first }, ...feed.items.filter((it) => it.type !== "post" || it.post.id !== first.id)] : feed.items;
    items.forEach((it, k) => {
      if (it.type === "ad") { out.push({ kind: "ad", key: `ad-${k}`, ad: it.ad }); return; }
      n += 1;
      out.push({ kind: "post", key: it.post.id, post: it.post });
      if (n % BREATH_EVERY === 0) out.push({ kind: "breath", key: `breath-${n}`, watched: n });
    });
    return out;
  }, [feed.items, first]);

  const [active, setActive] = useState(() => (back ? Math.max(0, rows.findIndex((r) => r.key === keptRaw(keep)?.on)) : 0));
  const opened = useRef(active);
  useLayoutEffect(() => {
    if (opened.current) box.current.querySelector(`[data-idx="${opened.current}"]`)?.scrollIntoView({ behavior: "instant", block: "start" });
  }, []);
  const on = rows[active]?.key;
  useEffect(() => {
    const k = keptRaw(keep);
    if (k && on) k.on = on;
  }, [keep, on, feed.items]);

  const stuck = feed.error && rows.length > 0;
  const last = rows.length - (stuck ? 0 : 1);
  // Where the last press is taking us. The next one counts on from there, even while it's still gliding.
  const aim = useRef({ to: 0, at: 0 });
  const go = useCallback((delta) => {
    const from = Date.now() - aim.current.at < 700 ? aim.current.to : active;
    const el = box.current?.querySelector(`[data-idx="${from + delta}"]`);
    if (!el) return;
    aim.current = { to: from + delta, at: Date.now(), again: 2 };
    announce(el.getAttribute("aria-label"));
    el.scrollIntoView({ behavior: glide(), block: "start" });
  }, [active]);

  // While the page is still filling in, Firefox now and then drops a glide and goes back to where it began. Finish it
  // then, unless they've scrolled themselves since.
  useEffect(() => {
    const el = box.current;
    const theirs = () => { aim.current.again = 0; };
    const stopped = () => {
      const { to, again } = aim.current;
      const goal = again > 0 && el.querySelector(`[data-idx="${to}"]`);
      if (!goal) return;
      if (Math.abs(goal.getBoundingClientRect().top - el.getBoundingClientRect().top) < 2) return theirs();
      aim.current.again -= 1;
      goal.scrollIntoView({ behavior: glide(), block: "start" });
    };
    const by = ["wheel", "touchstart", "pointerdown"];
    el.addEventListener("scrollend", stopped);
    for (const b of by) el.addEventListener(b, theirs, { passive: true });
    return () => {
      el.removeEventListener("scrollend", stopped);
      for (const b of by) el.removeEventListener(b, theirs);
    };
  }, []);

  // Arrow keys move between shorts; space pauses; M toggles sound; L likes; C is for subtitles. Letters can be turned
  // off in Settings, for people whose voice control or shaky hands press them by accident.
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      if (e.defaultPrevented) return; // a menu or the seek bar used it
      const letters = access().shortcuts;
      if (e.ctrlKey || e.metaKey || e.altKey || document.body.classList.contains("no-scroll")) return;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (document.querySelector(".short-sheet")) return;
      const cur = box.current?.querySelector(`[data-idx="${active}"]`);
      if (e.key === "ArrowDown" || (letters && e.key === "j") || e.key === "PageDown") { e.preventDefault(); go(1); }
      else if (e.key === "ArrowUp" || (letters && e.key === "k") || e.key === "PageUp") { e.preventDefault(); go(-1); }
      else if (e.key === " " && !t?.closest?.("button, a")) { e.preventDefault(); cur?.togglePause?.(); }
      else if (!letters) return;
      else if (e.key === "m" || e.key === "M") setMuted(!muted);
      else if (e.key === "l" || e.key === "L") cur?.like?.();
      else if (e.key === "c" || e.key === "C") setAccess({ subtitles: !access().subtitles });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, active, muted, setMuted]);

  const sentinel = useOnScreen(() => feed.hasMore && feed.more(), { rootMargin: "1600px" });

  return (
    <div className="shorts" ref={box}>
      <h1 className="sr-only">{tr("Shorts")}</h1>
      {/* First, so the keyboard gets to them without going through every short. */}
      {rows.length > 1 && (
        <div className="shorts-nav">
          <button onClick={() => go(-1)} disabled={active === 0} aria-label={tr("Previous short")}><Icon name="back" size={22} stroke={2.2} className="rot90" /></button>
          <button onClick={() => go(1)} disabled={active >= last} aria-label={tr("Next short")}><Icon name="forward" size={22} stroke={2.2} className="rot90" /></button>
        </div>
      )}
      {rows.map((r, idx) => {
        if (r.kind === "ad") return <AdShort key={r.key} ad={r.ad} idx={idx} onActive={setActive} />;
        if (r.kind === "breath") return <Breath key={r.key} watched={r.watched} idx={idx} active={idx === active} onActive={setActive} onNext={() => go(1)} />;
        return (
          <Short
            key={r.key}
            post={r.post}
            link={r.post === first ? link : null}
            idx={idx}
            active={idx === active}
            ahead={idx > active && idx <= active + (less ? 1 : 2) && (plays === active || rows[active]?.kind !== "post")}
            poster={Math.abs(idx - active) <= 1}
            close={Math.abs(idx - active) <= 2}
            onPlays={setPlays}
            muted={muted}
            setMuted={setMuted}
            onActive={setActive}
          />
        );
      })}
      {stuck && <MoreFailed message={feed.error} onRetry={feed.retry} idx={rows.length} onActive={setActive} />}
      {feed.error && rows.length === 0 && <section className="short"><LoadError message={feed.error} onRetry={feed.retry} /></section>}
      {!feed.loading && !feed.error && rows.length === 0 && (
        <section className="short"><div className="short-empty"><Icon name="reels" size={40} /><h2>{tr("No shorts yet")}</h2><p>{tr("Be the first: tap Create and choose Short.")}</p></div></section>
      )}
      {feed.loading && rows.length === 0 && <section className="short"><div className="short-stage short-skeleton" /></section>}
      <div ref={sentinel} className="shorts-sentinel" />
    </div>
  );
}

export default function Reels() {
  return <ShortsFeed />;
}
