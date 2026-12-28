import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { announce, playsItself } from "../lib/a11y";
import { rightSize, useRightSize } from "../lib/data";
import { onForget } from "../lib/cache";
import { replyToStory } from "../lib/chat";
import { timeAgo } from "../lib/format";
import Avatar from "./Avatar";
import Menu from "./Menu";
import Modal from "./Modal";
import { toast } from "./PostCard";
import ReportModal from "./ReportModal";
import UserRow from "./UserRow";
import LoadError from "./LoadError";
import Icon from "./Icon";
import { useDialog } from "../lib/layers";
import { needAccount, signedIn } from "../lib/join";
import { tr } from "../lib/tr";

const PHOTO_MS = 5000;

/** Where to start with someone: at their first story you haven't seen. */
const firstNew = (group) => Math.max(0, group?.stories.findIndex((s) => !s.seen) ?? 0);

/** After a failed load: whether there's nothing to show any more, and not just no connection. */
export const isGone = (e) => e.status === 403 || e.status === 404;

/** Stories watched here. A list can load before the server has heard about the last one. */
const seenHere = new Set();
onForget(() => seenHere.clear());
const withSeen = (stories) => stories.map((s) => (seenHere.has(s.id) ? { ...s, seen: true } : s));

const watchHidden = (fn) => {
  document.addEventListener("visibilitychange", fn);
  return () => document.removeEventListener("visibilitychange", fn);
};

/** Turning the sound off lasts until the page closes, not just for one video. */
let soundOff = false;

/**
 * Full-screen story player. groups: [{user, stories}]: plays each person's stories in turn.
 * startStory: which one of the first group to open with, instead of the first unseen one.
 * highlightMenu: what the owner can do with the highlight that's playing, as items for a Menu.
 */
export function StoryViewer({ groups: given, startGroup = 0, startStory, onClose, onSeen, highlightMenu }) {
  const { user: me } = useAuth();
  // The list behind it can load again meanwhile, in another order. What's being watched stays.
  const [groups] = useState(given);
  const [g, setG] = useState(startGroup);
  const [i, setI] = useState(() => startStory ?? firstNew(groups[startGroup]));
  const [progress, setProgress] = useState(0);
  const [paused, setPaused] = useState(() => !playsItself());
  const [held, setHeld] = useState(false); // pressed and held to pause
  const [menu, setMenu] = useState(false); // its menu is open
  const [busy, setBusy] = useState(false); // writing a reply, or deleting it
  const hidden = useSyncExternalStore(watchHidden, () => document.hidden); // another app or tab is in front
  const [drag, setDrag] = useState(0); // swipe-down distance
  const [panel, setPanel] = useState(null); // viewers | highlight | report
  const [muted, setMuted] = useState(soundOff);
  const [seenBy, setSeenBy] = useState(null);
  const videoRef = useRef(null);
  const box = useDialog(onClose);
  const group = groups[g];
  const story = group?.stories[i];
  const address = useRightSize(story);
  const [there, setThere] = useState(null); // the address of what has loaded
  const arrived = there === address;
  const [failed, setFailed] = useState(null); // the address of what couldn't be loaded
  const [attempt, setAttempt] = useState(0);
  const broken = failed === address;
  const stopped = paused || busy;
  const waits = paused || held || menu || busy || hidden || !!panel;
  const came = () => {
    setThere(address);
    setFailed(null);
  };
  const again = useCallback(() => {
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!broken) return;
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [broken, again]);

  const next = useCallback(() => {
    setProgress(0);
    if (i + 1 < group.stories.length) setI(i + 1);
    else if (g + 1 < groups.length) {
      setG(g + 1);
      setI(firstNew(groups[g + 1]));
    } else onClose();
  }, [i, g, group, groups, onClose]);
  const prev = () => {
    setProgress(0);
    if (i > 0) setI(i - 1);
    else if (g > 0) {
      setG(g - 1);
      setI(groups[g - 1].stories.length - 1);
    }
  };

  useEffect(() => {
    if (!story || !arrived) return;
    // Logged-out visitors watch without being counted as viewers.
    if (me && !story.seen && group.user.id !== me.id) {
      api(`/stories/${story.id}/view`, { method: "POST" }).catch(() => {});
      story.seen = true;
      seenHere.add(story.id);
      onSeen?.(group.user.id, story.id);
    }
  }, [story, arrived, group, me, onSeen]);

  // What's on screen changes by itself, so a screen reader has to be told.
  const count = group?.stories.length;
  useEffect(() => {
    if (story) announce(`${tr("{name}, story {i} of {n}", { name: group.user.username, i: i + 1, n: count })}, ${story.media_type === "video" ? tr("video") : tr("photo")}${story.alt ? `: ${story.alt}` : ""}${story.caption ? `: ${story.caption}` : ""}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story?.id]);

  // The next photo comes in while this one is watched.
  useEffect(() => {
    const after = group?.stories[i + 1];
    if (arrived && after && after.media_type !== "video") new Image().src = rightSize(after);
  }, [arrived, group, i]);

  // Photos advance on a timer, which waits for the photo; videos advance when they end.
  useEffect(() => {
    if (!story || story.media_type === "video" || !arrived || waits) return;
    const t0 = Date.now() - progress * PHOTO_MS;
    const t = setInterval(() => {
      const p = (Date.now() - t0) / PHOTO_MS;
      if (p >= 1) next();
      else setProgress(p);
    }, 50);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story, arrived, waits, next]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (waits) v.pause();
    else v.play().catch((e) => {
      // The browser only lets it start without sound here. Better that than a still picture.
      if (e.name !== "NotAllowedError" || v.muted) return;
      setMuted(true);
      v.muted = true;
      v.play().catch(() => {});
    });
  }, [waits, story, attempt]);

  useEffect(() => {
    const onKey = (e) => {
      if (panel || e.target.closest?.("input, textarea, [role=menu], [role=alertdialog]")) return;
      if (e.key === "ArrowRight") next();
      if (e.key === "ArrowLeft") prev();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Tap the left third to go back, anywhere else to go forward. Press and hold to pause.
  // Swipe down to close, swipe sideways to jump to the previous or next person.
  const press = useRef(null);
  const gesture = {
    down: (e) => {
      if (e.button > 0) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const rect = e.currentTarget.getBoundingClientRect();
      press.current = { x: e.clientX, y: e.clientY, t: Date.now(), rect, timer: setTimeout(() => setHeld(true), 220) };
      const move = (ev) => press.current && setDrag(ev.clientY - press.current.y);
      press.current.move = move;
      e.currentTarget.addEventListener("pointermove", move);
    },
    up: (e) => {
      const p = press.current;
      if (!p) return;
      clearTimeout(p.timer);
      e.currentTarget.removeEventListener("pointermove", p.move);
      press.current = null;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      const wasHeld = held;
      setHeld(false);
      setDrag(0);
      if (dy > 110 && Math.abs(dy) > Math.abs(dx)) return onClose();
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy)) return dx < 0 ? nextGroup() : prevGroup();
      if (wasHeld || Date.now() - p.t > 220) return;
      if (e.clientX - p.rect.left < p.rect.width / 3) prev();
      else next();
    },
    cancel: (e) => {
      const p = press.current;
      if (p) {
        clearTimeout(p.timer);
        e.currentTarget.removeEventListener("pointermove", p.move);
      }
      press.current = null;
      setHeld(false);
      setDrag(0);
    },
  };
  const nextGroup = () => {
    setProgress(0);
    if (g + 1 < groups.length) {
      setG(g + 1);
      setI(firstNew(groups[g + 1]));
    } else onClose();
  };
  const prevGroup = () => {
    setProgress(0);
    if (g > 0) {
      setG(g - 1);
      setI(firstNew(groups[g - 1]));
    } else setI(0);
  };

  useEffect(() => {
    setSeenBy(null);
    if (!story || !me || group?.user.id !== me.id) return;
    api(`/stories/${story.id}/viewers`).then(setSeenBy).catch(() => {});
  }, [story, group, me]);

  if (!story) return null;
  const mine = !!me && group.user.id === me.id;
  const peek = (k) => {
    const pg = groups[k];
    if (!pg) return null;
    const ps = pg.stories.find((x) => !x.seen) || pg.stories[0];
    return (
      <button type="button" className="story-peek" onClick={() => { setProgress(0); setG(k); setI(firstNew(pg)); }} aria-label={tr("{name}'s story", { name: pg.user.username })}>
        <img src={ps.thumb_url || ps.url} alt="" draggable={false} />
        <span className="story-peek-who"><Avatar user={pg.user} size={44} /><b>{pg.user.username}</b><span>{timeAgo(ps.created_at)}</span></span>
      </button>
    );
  };

  const remove = async () => {
    // Hold the story still meanwhile, or it could move on to the next one.
    setBusy(true);
    try {
      await api(`/stories/${story.id}`, { method: "DELETE" });
    } catch (e) {
      setBusy(false);
      return toast(e.message);
    }
    changed();
    onClose();
    toast(tr("Story deleted"), {
      action: tr("Undo"),
      onAction: () => api(`/stories/${story.id}/restore`, { method: "POST" }).then(changed).catch((e) => toast(e.message)),
    });
  };

  return createPortal(
    <div className="story-viewer" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("{name}'s story", { name: group.user.username })} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="story-backdrop" style={{ backgroundImage: `url(${story.thumb_url || story.url})` }} aria-hidden="true" />
      <div className="story-brand">{tr("Human")}</div>
      <button type="button" className="story-close-outer" onClick={onClose} aria-label={tr("Close stories")}><Icon name="close" size={28} /></button>
      <div className="story-stage">
        <div className="story-side left">{peek(g - 1)}</div>
        {(g > 0 || i > 0) && <button type="button" className="story-arrow left" onClick={prev} aria-label={tr("Previous story")}><Icon name="back" size={20} /></button>}
      <div className="story-frame">
        <div className={group.stories.length > 40 ? "story-bars many" : "story-bars"}>
          {group.stories.map((s, k) => (
            <div key={s.id} className="bar"><div style={{ width: k < i ? "100%" : k === i ? `${progress * 100}%` : "0%" }} /></div>
          ))}
        </div>
        <div className="story-top">
          <Link to={`/${group.user.username}`} onClick={onClose} className="row gap plain light">
            <Avatar user={group.user} size={34} />
            <span className="story-who"><b>{group.user.username}</b><span className="dim">{timeAgo(story.created_at)}</span></span>
          </Link>
          <span className="grow" />
          {story.close_friends && <span className="story-close" title={tr("Only close friends can see this story")}><Icon name="star" size={13} /> {tr("Close friends")}</span>}
          {story.media_type === "video" && (
            <button className="icon-btn light" onClick={() => setMuted((soundOff = !muted))} aria-label={muted ? tr("Unmute") : tr("Mute")}><Icon name={muted ? "mute" : "volume"} size={20} /></button>
          )}
          <button className="icon-btn light" onClick={() => { setPaused(!stopped); setBusy(false); }} aria-label={stopped ? tr("Play") : tr("Pause")}><Icon name={stopped ? "play" : "pause"} size={20} /></button>
          {!mine && <Menu items={[{ label: tr("Report"), danger: true, onClick: () => signedIn(tr("report stories")) && setPanel("report") }]} onToggle={setMenu} label={tr("Story options")} />}
          {mine && highlightMenu && <Menu items={highlightMenu.map((item) => ({ ...item, onClick: () => { setPaused(true); item.onClick(); } }))} onToggle={setMenu} label={tr("Highlight options")} />}
          <button className="icon-btn light story-x" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={22} /></button>
        </div>
        <div
          className="story-media"
          key={story.id}
          onPointerDown={gesture.down}
          onPointerUp={gesture.up}
          onPointerCancel={gesture.cancel}
          onContextMenu={(e) => e.preventDefault()}
          style={drag ? { transform: `translateY(${Math.max(0, drag)}px) scale(${1 - Math.max(0, drag) / 1500})` } : undefined}
        >
          <div className="story-fill" style={{ backgroundImage: `url(${story.thumb_url || story.url})` }} aria-hidden="true" />
          {story.media_type === "video" ? (
            <video
              key={attempt}
              ref={videoRef}
              src={address}
              autoPlay={!waits}
              aria-label={story.alt || tr("Video in {name}'s story", { name: group.user.username })}
              playsInline
              muted={muted}
              onWaiting={() => setThere(null)}
              onPlaying={came}
              onLoadedData={came}
              onError={() => setFailed(address)}
              onTimeUpdate={(e) => setProgress(e.target.currentTime / (e.target.duration || 1))}
              onEnded={next}
            />
          ) : (
            <img key={attempt} src={address} onLoad={came} onError={() => setFailed(address)} alt={story.alt || tr("Photo in {name}'s story", { name: group.user.username })} draggable={false} />
          )}
          {story.ai_label === "edited" && <div className="story-ai"><Icon name="flag" size={13} /> {tr("Edited with AI")}</div>}
          {story.caption && <div className="story-caption">{story.caption}</div>}
          {!arrived && !broken && !held && <div className="story-wait" role="img" aria-label={tr("Loading")}><span className="spinner" /></div>}
          {held && <div className="story-paused" aria-hidden="true"><Icon name="pause" size={36} /></div>}
        </div>
        {broken && <div className="story-broken"><LoadError message={tr("Couldn't load this story")} onRetry={again} /></div>}
        <div className="story-bottom">
          {mine ? (
            <div className="story-owner-bar">
              <button type="button" className="seen-by" onClick={() => setPanel("viewers")}>
                <span className="seen-faces">{seenBy?.slice(0, 3).map((u) => <Avatar key={u.id} user={u} size={24} />)}</span>
                <span>{seenBy == null ? tr("Viewers") : seenBy.length ? tr("Seen by {n}", { n: seenBy.length }) : tr("No views yet")}</span>
              </button>
              <span className="grow" />
              <button type="button" className="story-tool" onClick={() => setPanel("highlight")}><Icon name="heart" size={20} /><span>{tr("Highlight")}</span></button>
              <button type="button" className="story-tool" onClick={remove}><Icon name="trash" size={20} /><span>{tr("Delete")}</span></button>
            </div>
          ) : me ? (
            <StoryReply key={story.id} story={story} owner={group.user} onPause={setBusy} />
          ) : (
            <div className="story-reply">
              <button type="button" className="btn wide" onClick={() => { setPaused(true); needAccount(tr("reply to {name}", { name: group.user.username })); }}>{tr("Log in to reply")}</button>
            </div>
          )}
        </div>
      </div>
        {(g + 1 < groups.length || i + 1 < group.stories.length) && <button type="button" className="story-arrow right" onClick={next} aria-label={tr("Next story")}><Icon name="forward" size={20} /></button>}
        <div className="story-side right">{peek(g + 1)}</div>
      </div>
      {panel === "viewers" && <Viewers storyId={story.id} onClose={() => setPanel(null)} />}
      {panel === "highlight" && <AddToHighlight storyIds={[story.id]} onClose={() => setPanel(null)} />}
      {panel === "report" && <ReportModal who={group.user} targetType="story" targetId={story.id} onClose={() => setPanel(null)} />}
    </div>,
    document.body
  );
}

/** A story came or went, and may have been in a highlight. */
const changed = () => ["stories-changed", "highlights-changed"].forEach((name) => window.dispatchEvent(new Event(name)));

const REACTIONS = ["❤️", "😂", "😮", "😢", "🔥", "👏", "😍", "🙌"];

/** Reply box and quick reactions under someone else's story. Both land in your chat with them. */
function StoryReply({ story, owner, onPause }) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [burst, setBurst] = useState(null);
  const { user: me } = useAuth();
  // Going on to another story while writing leaves nothing waiting.
  useEffect(() => () => onPause(false), [onPause]);
  const send = async (body) => {
    setBusy(true);
    try {
      await replyToStory(me, story, owner.username, body);
      if (body.reaction) {
        setBurst(body.reaction);
        setTimeout(() => setBurst(null), 1100);
      }
      setText("");
      setOpen(false);
      onPause(false);
      toast(tr("Sent to {name}", { name: owner.username }));
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="story-reply">
      {burst && <div className="reaction-burst" aria-hidden="true">{Array.from({ length: 7 }, (_, k) => <span key={k} style={{ "--i": k }}>{burst}</span>)}</div>}
      {open && (
        <div className="reaction-row">
          {REACTIONS.map((r, k) => (
            <button key={r} type="button" style={{ animationDelay: `${k * 25}ms` }} disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={() => send({ reaction: r })} aria-label={tr("React {emoji}", { emoji: r })}>{r}</button>
          ))}
        </div>
      )}
      <form className="story-reply-row" onSubmit={(e) => { e.preventDefault(); if (text.trim()) send({ body: text }); }}>
        <input
          aria-label={tr("Reply to {name}", { name: owner.username })}
          placeholder={tr("Reply to {name}…", { name: owner.username })}
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => { setOpen(true); onPause(true); }}
          onBlur={() => { if (!text) { setOpen(false); onPause(false); } }}
        />
        {text.trim() ? (
          <button className="icon-btn light" disabled={busy} aria-label={tr("Send reply")}><Icon name="send" size={22} /></button>
        ) : (
          <button type="button" className="icon-btn light" onClick={() => send({ reaction: "❤️" })} disabled={busy} aria-label={tr("Like story")}><Icon name="heart" size={24} /></button>
        )}
      </form>
    </div>
  );
}

function Viewers({ storyId, onClose }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api(`/stories/${storyId}/viewers`).then(setList).catch((e) => setError(e.message));
  }, [storyId]);
  useEffect(load, [load]);
  return (
    <Modal title={`${tr("Viewers")}${list ? ` (${list.length})` : ""}`} onClose={onClose}>
      {error && <LoadError message={error} onRetry={load} />}
      {list?.length === 0 && <p className="muted">{tr("No views yet.")}</p>}
      {list?.map((u) => <UserRow key={u.id} user={u} onClick={onClose} />)}
    </Modal>
  );
}

/** Adds stories to an existing highlight or a new one. */
export function AddToHighlight({ storyIds, onClose }) {
  const { user } = useAuth();
  const [list, setList] = useState(null);
  const [title, setTitle] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api(`/users/${user.username}/highlights`).then(setList).catch((e) => setError(e.message));
  }, [user.username]);
  useEffect(load, [load]);
  const done = (text) => {
    setMsg(text);
    window.dispatchEvent(new Event("highlights-changed"));
    setTimeout(onClose, 700);
  };
  const refused = (e) => {
    setMsg(e.message);
    setBusy(false);
  };
  const add = async (h) => {
    setBusy(true);
    try {
      await api(`/highlights/${h.id}`, { method: "PATCH", body: { add: storyIds } });
      done(tr("Added to {title}", { title: h.title }));
    } catch (e) {
      refused(e);
    }
  };
  const create = async () => {
    setBusy(true);
    try {
      await api("/highlights", { method: "POST", once: true, body: { title, story_ids: storyIds } });
      done(tr("Created {title}", { title }));
    } catch (e) {
      refused(e);
    }
  };
  return (
    <Modal title={tr("Add to highlight")} onClose={onClose}>
      <div className="stack">
        {error && <LoadError message={error} onRetry={load} />}
        {list?.map((h) => (
          <button key={h.id} className="hl-row" disabled={busy} onClick={() => add(h)}>
            <span className="hl-ring small">{h.cover_url ? <img src={h.cover_url} alt="" /> : null}</span>
            <span className="grow">{h.title}</span>
            <span className="muted tiny">{h.item_count}/150</span>
          </button>
        ))}
        <div className="row gap">
          <input aria-label={tr("New highlight name")} placeholder={tr("New highlight name")} value={title} maxLength={30} onChange={(e) => setTitle(e.target.value)} />
          <button className="btn primary" disabled={busy || !title.trim()} onClick={create}>{tr("Create")}</button>
        </div>
        {msg && <p role="status" className="muted small">{msg}</p>}
      </div>
    </Modal>
  );
}

/** The row of story circles at the top of the home feed. */
export function StoryTray({ onCreate }) {
  const { user } = useAuth();
  const [tray, setTray] = useState(null);
  const [open, setOpen] = useState(null);
  const load = useCallback(() => api("/stories/feed").then((all) => setTray(all.map((t) => {
    const stories = withSeen(t.stories);
    return { ...t, stories, has_unseen: stories.some((s) => !s.seen) };
  }))).catch(() => {}), []); // without a connection, what's there stays
  useEffect(() => {
    load();
    window.addEventListener("stories-changed", load);
    window.addEventListener("online", load);
    return () => {
      window.removeEventListener("stories-changed", load);
      window.removeEventListener("online", load);
    };
  }, [load]);
  const mine = tray?.find((t) => t.user.id === user.id);
  const others = tray?.filter((t) => t.user.id !== user.id) || [];
  const groups = [...(mine ? [mine] : []), ...others];
  const star = (t) => t.stories.some((s) => s.close_friends) && <span className="ring-star" title={tr("Close friends")}><Icon name="star" size={11} /></span>;
  return (
    <div className="story-tray">
      <button type="button" className="story-bubble" aria-label={mine ? tr("Your story") : tr("Add to your story")} onClick={() => (mine ? setOpen(0) : onCreate())}>
        <div className={mine ? (mine.has_unseen ? "ring" : "ring seen") : "ring none"}>
          <Avatar user={user} size={60} />
          {!mine && <span className="plus"><Icon name="plus" size={12} stroke={3} /></span>}
        </div>
        <span>{tr("Your story")}</span>
      </button>
      {mine && <button className="story-add-small" onClick={onCreate} aria-label={tr("Add to your story")}><Icon name="plus" size={12} stroke={3} /></button>}
      {others.map((t) => (
        <button type="button" key={t.user.id} className="story-bubble" aria-label={`${tr("{name}'s story", { name: t.user.username })}${t.has_unseen ? `, ${tr("new")}` : ""}${t.stories.some((s) => s.close_friends) ? `, ${tr("Close friends")}` : ""}`} onClick={() => setOpen(groups.indexOf(t))}>
          <div className={t.has_unseen ? "ring" : "ring seen"}><Avatar user={t.user} size={60} />{star(t)}</div>
          <span>{t.user.username}</span>
        </button>
      ))}
      {tray && tray.length === 0 && <span className="muted small tray-empty">{tr("Stories from people you follow show up here.")}</span>}
      {open !== null && (
        <StoryViewer
          groups={groups}
          startGroup={open}
          onClose={() => { setOpen(null); load(); }}
        />
      )}
    </div>
  );
}

/** The photo on a profile. With stories from the last day it gets a ring, and opens them. */
export function StoryAvatar({ user, size }) {
  const [stories, setStories] = useState([]);
  const [open, setOpen] = useState(false);
  const { username, can_view: canView } = user;
  const load = useCallback(() => {
    if (canView) api(`/users/${username}/stories`).then((all) => setStories(withSeen(all))).catch((e) => isGone(e) && setStories([]));
    else setStories([]);
  }, [username, canView]);
  useEffect(() => {
    load();
    window.addEventListener("stories-changed", load);
    return () => window.removeEventListener("stories-changed", load);
  }, [load]);
  if (!stories.length) return <Avatar user={user} size={size} />;
  const fresh = !user.is_me && stories.some((s) => !s.seen);
  return (
    <>
      <button type="button" className={fresh ? "profile-story ring" : "profile-story ring seen"} onClick={() => setOpen(true)} aria-label={`${user.is_me ? tr("Your story") : tr("{name}'s story", { name: username })}${fresh ? `, ${tr("new")}` : ""}`}>
        <Avatar user={user} size={size} />
      </button>
      {open && <StoryViewer groups={[{ user, stories }]} onClose={() => { setOpen(false); load(); }} />}
    </>
  );
}
