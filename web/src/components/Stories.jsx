import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { announce, playsItself } from "../lib/a11y";
import { rightSize, useRightSize } from "../lib/data";
import { replyToStory } from "../lib/chat";
import { timeAgo } from "../lib/format";
import Avatar from "./Avatar";
import Menu from "./Menu";
import Modal from "./Modal";
import { toast } from "./PostCard";
import ReportModal from "./ReportModal";
import UserRow from "./UserRow";
import Icon from "./Icon";
import { ask } from "./Dialogs";
import { useDialog } from "../lib/layers";
import { needAccount, signedIn } from "../lib/join";
import { locale, tr } from "../lib/tr";

const PHOTO_MS = 5000;

/** Full-screen story player. groups: [{user, stories}] — plays each person's stories in turn. */
export function StoryViewer({ groups, startGroup = 0, onClose, onSeen, onDeleteHighlight }) {
  const { user: me } = useAuth();
  const [g, setG] = useState(startGroup);
  const [i, setI] = useState(() => {
    const first = groups[startGroup]?.stories.findIndex((s) => !s.seen);
    return first > 0 ? first : 0;
  });
  const [progress, setProgress] = useState(0);
  const [paused, setPaused] = useState(() => !playsItself());
  const [held, setHeld] = useState(false); // pressed and held to pause
  const [drag, setDrag] = useState(0); // swipe-down distance
  const [panel, setPanel] = useState(null); // viewers | highlight | report
  const [muted, setMuted] = useState(false);
  const [seenBy, setSeenBy] = useState(null);
  const videoRef = useRef(null);
  const box = useDialog(onClose);
  const group = groups[g];
  const story = group?.stories[i];
  const address = useRightSize(story);
  const [there, setThere] = useState(null); // the address of what has loaded
  const arrived = there === address;

  const next = useCallback(() => {
    setProgress(0);
    if (i + 1 < group.stories.length) setI(i + 1);
    else if (g + 1 < groups.length) {
      setG(g + 1);
      setI(0);
    } else onClose();
  }, [i, g, group, groups.length, onClose]);
  const prev = () => {
    setProgress(0);
    if (i > 0) setI(i - 1);
    else if (g > 0) {
      setG(g - 1);
      setI(groups[g - 1].stories.length - 1);
    }
  };

  useEffect(() => {
    if (!story) return;
    // Logged-out visitors watch without being counted as viewers.
    if (me && !story.seen && group.user.id !== me.id) {
      api(`/stories/${story.id}/view`, { method: "POST" }).catch(() => {});
      story.seen = true;
      onSeen?.(group.user.id, story.id);
    }
  }, [story, group, me, onSeen]);

  // What's on screen changes by itself, so a screen reader has to be told.
  const count = group?.stories.length;
  useEffect(() => {
    if (story) announce(`${tr("{name}, story {i} of {n}", { name: group.user.username, i: i + 1, n: count })}, ${story.media_type === "video" ? tr("video") : tr("photo")}${story.caption ? `: ${story.caption}` : ""}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story?.id]);

  // The next photo comes in while this one is watched.
  useEffect(() => {
    const after = group?.stories[i + 1];
    if (arrived && after && after.media_type !== "video") new Image().src = rightSize(after);
  }, [arrived, group, i]);

  // Photos advance on a timer, which waits for the photo; videos advance when they end.
  useEffect(() => {
    if (!story || story.media_type === "video" || !arrived || paused || held || panel) return;
    const t0 = Date.now() - progress * PHOTO_MS;
    const t = setInterval(() => {
      const p = (Date.now() - t0) / PHOTO_MS;
      if (p >= 1) next();
      else setProgress(p);
    }, 50);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story, arrived, paused, held, panel, next]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (paused || held || panel) v.pause();
    else v.play().catch(() => {});
  }, [paused, held, panel, story]);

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
      setI(0);
    } else onClose();
  };
  const prevGroup = () => {
    setProgress(0);
    if (g > 0) {
      setG(g - 1);
      setI(0);
    } else setI(0);
  };

  useEffect(() => {
    setSeenBy(null);
    if (!story || !me || group?.user.id !== me.id) return;
    api(`/stories/${story.id}/viewers`).then(setSeenBy).catch(() => setSeenBy([]));
  }, [story, group, me]);

  if (!story) return null;
  const mine = !!me && group.user.id === me.id;
  const peek = (k) => {
    const pg = groups[k];
    if (!pg) return null;
    const ps = pg.stories.find((x) => !x.seen) || pg.stories[0];
    return (
      <button type="button" className="story-peek" onClick={() => { setProgress(0); setG(k); setI(0); }} aria-label={tr("{name}'s story", { name: pg.user.username })}>
        <img src={ps.thumb_url || ps.url} alt="" draggable={false} />
        <span className="story-peek-who"><Avatar user={pg.user} size={44} /><b>{pg.user.username}</b><span>{timeAgo(ps.created_at)}</span></span>
      </button>
    );
  };

  const remove = async () => {
    // Hold the story still while the question is up, or it could move on to the next one.
    setPaused(true);
    if (!(await ask(tr("Delete this story?"), { body: tr("It will also leave any highlight it is in."), confirm: tr("Delete"), danger: true }))) return setPaused(false);
    try {
      await api(`/stories/${story.id}`, { method: "DELETE" });
    } catch (e) {
      setPaused(false);
      return toast(e.message);
    }
    window.dispatchEvent(new Event("stories-changed"));
    onClose();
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
        <div className="story-bars">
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
          {story.media_type === "video" && (
            <button className="icon-btn light" onClick={() => setMuted(!muted)} aria-label={muted ? tr("Unmute") : tr("Mute")}><Icon name={muted ? "mute" : "volume"} size={20} /></button>
          )}
          <button className="icon-btn light" onClick={() => setPaused(!paused)} aria-label={paused ? tr("Play") : tr("Pause")}><Icon name={paused ? "play" : "pause"} size={20} /></button>
          {!mine && <Menu items={[{ label: tr("Report"), danger: true, onClick: () => signedIn(tr("report stories")) && setPanel("report") }]} label={tr("Story options")} />}
          {mine && onDeleteHighlight && <Menu items={[{ label: tr("Delete highlight"), icon: "trash", danger: true, onClick: () => { setPaused(true); onDeleteHighlight(); } }]} label={tr("Highlight options")} />}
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
              ref={videoRef}
              src={address}
              autoPlay={!paused}
              aria-label={tr("Video in {name}'s story", { name: group.user.username })}
              playsInline
              muted={muted}
              onWaiting={() => setThere(null)}
              onPlaying={() => setThere(address)}
              onLoadedData={() => setThere(address)}
              onError={() => setThere(address)}
              onTimeUpdate={(e) => setProgress(e.target.currentTime / (e.target.duration || 1))}
              onEnded={next}
            />
          ) : (
            <img src={address} onLoad={() => setThere(address)} onError={() => setThere(address)} alt={tr("Photo in {name}'s story", { name: group.user.username })} draggable={false} />
          )}
          {story.ai_label === "edited" && <div className="story-ai"><Icon name="flag" size={13} /> {tr("Edited with AI")}</div>}
          {story.caption && <div className="story-caption">{story.caption}</div>}
          {!arrived && !held && <div className="story-wait" role="img" aria-label={tr("Loading")}><span className="spinner" /></div>}
          {held && <div className="story-paused" aria-hidden="true"><Icon name="pause" size={36} /></div>}
        </div>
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
            <StoryReply key={story.id} story={story} owner={group.user} onPause={setPaused} />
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

const REACTIONS = ["❤️", "😂", "😮", "😢", "🔥", "👏", "😍", "🙌"];

/** Reply box and quick reactions under someone else's story. Both land in your chat with them. */
function StoryReply({ story, owner, onPause }) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [burst, setBurst] = useState(null);
  const { user: me } = useAuth();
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
  useEffect(() => {
    api(`/stories/${storyId}/viewers`).then(setList).catch(() => setList([]));
  }, [storyId]);
  return (
    <Modal title={`${tr("Viewers")}${list ? ` (${list.length})` : ""}`} onClose={onClose}>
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
  useEffect(() => {
    api(`/users/${user.username}/highlights`).then(setList).catch(() => setList([]));
  }, [user.username]);
  const done = (text) => {
    setMsg(text);
    window.dispatchEvent(new Event("highlights-changed"));
    setTimeout(onClose, 700);
  };
  const add = async (h) => {
    try {
      await api(`/highlights/${h.id}`, { method: "PATCH", body: { add: storyIds } });
      done(tr("Added to {title}", { title: h.title }));
    } catch (e) {
      setMsg(e.message);
    }
  };
  const create = async () => {
    try {
      await api("/highlights", { method: "POST", body: { title, story_ids: storyIds } });
      done(tr("Created {title}", { title }));
    } catch (e) {
      setMsg(e.message);
    }
  };
  return (
    <Modal title={tr("Add to highlight")} onClose={onClose}>
      <div className="stack">
        {list?.map((h) => (
          <button key={h.id} className="hl-row" onClick={() => add(h)}>
            <span className="hl-ring small">{h.cover_url ? <img src={h.cover_url} alt="" /> : null}</span>
            <span className="grow">{h.title}</span>
            <span className="muted tiny">{h.item_count}/150</span>
          </button>
        ))}
        <div className="row gap">
          <input aria-label={tr("New highlight name")} placeholder={tr("New highlight name")} value={title} maxLength={30} onChange={(e) => setTitle(e.target.value)} />
          <button className="btn primary" disabled={!title.trim()} onClick={create}>{tr("Create")}</button>
        </div>
        {msg && <p className="muted small">{msg}</p>}
      </div>
    </Modal>
  );
}

/** The row of story circles at the top of the home feed. */
export function StoryTray({ onCreate }) {
  const { user } = useAuth();
  const [tray, setTray] = useState(null);
  const [open, setOpen] = useState(null);
  const load = useCallback(() => api("/stories/feed").then(setTray).catch(() => setTray([])), []);
  useEffect(() => {
    load();
    window.addEventListener("stories-changed", load);
    return () => window.removeEventListener("stories-changed", load);
  }, [load]);
  const mine = tray?.find((t) => t.user.id === user.id);
  const others = tray?.filter((t) => t.user.id !== user.id) || [];
  const groups = [...(mine ? [mine] : []), ...others];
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
        <button type="button" key={t.user.id} className="story-bubble" aria-label={`${tr("{name}'s story", { name: t.user.username })}${t.has_unseen ? `, ${tr("new")}` : ""}`} onClick={() => setOpen(groups.indexOf(t))}>
          <div className={t.has_unseen ? "ring" : "ring seen"}><Avatar user={t.user} size={60} /></div>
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

/** Highlights row on a profile. */
export function Highlights({ username, isMe }) {
  const [list, setList] = useState([]);
  const [open, setOpen] = useState(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => api(`/users/${username}/highlights`).then(setList).catch(() => setList([])), [username]);
  useEffect(() => {
    load();
    window.addEventListener("highlights-changed", load);
    return () => window.removeEventListener("highlights-changed", load);
  }, [load]);
  const play = async (h) => {
    try {
      const r = await api(`/highlights/${h.id}`);
      if (!r.stories.length) return isMe ? remove(h) : toast(tr("This highlight is empty"));
      const owner = await api(`/users/${username}`);
      setOpen({ user: owner, stories: r.stories.map((s) => ({ ...s, seen: true })), id: h.id, title: h.title, highlight: h });
    } catch (e) {
      toast(e.message);
    }
  };
  const remove = async (h) => {
    if (!(await ask(tr("Delete the highlight \"{title}\"?", { title: h.title }), { body: tr("The stories stay in your archive."), confirm: tr("Delete"), danger: true }))) return;
    try {
      await api(`/highlights/${h.id}`, { method: "DELETE" });
      setOpen(null);
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!list.length && !isMe) return null;
  return (
    <section className="highlights">
      {isMe && (
        <button type="button" className="hl" onClick={() => setCreating(true)} aria-label={tr("New highlight")}>
          <span className="hl-ring new"><Icon name="plus" size={28} stroke={1.5} /></span>
          <span>{tr("New")}</span>
        </button>
      )}
      {list.map((h) => (
        <button type="button" className="hl" key={h.id} onClick={() => play(h)} title={h.title}>
          <span className="hl-ring">{h.cover_url ? <img src={h.cover_url} alt="" /> : null}</span>
          <span>{h.title}</span>
        </button>
      ))}
      {open && <StoryViewer groups={[open]} onClose={() => setOpen(null)} onDeleteHighlight={isMe ? () => remove(open.highlight) : undefined} />}
      {creating && <NewHighlight onClose={() => { setCreating(false); load(); }} />}
    </section>
  );
}

function NewHighlight({ onClose }) {
  const [stories, setStories] = useState(null);
  const [picked, setPicked] = useState([]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    api("/me/stories/archive").then(setStories).catch(() => setStories([]));
  }, []);
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= 150 ? p : [...p, id]));
  const create = async () => {
    try {
      await api("/highlights", { method: "POST", body: { title, story_ids: picked } });
      onClose();
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <Modal
      title={tr("New highlight")}
      wide
      onClose={onClose}
      footer={
        <div className="row gap">
          <input aria-label={tr("Highlight name")} placeholder={tr("Name")} value={title} maxLength={30} onChange={(e) => setTitle(e.target.value)} />
          <span className="muted small">{picked.length}/150</span>
          <button className="btn primary" disabled={!title.trim() || !picked.length} onClick={create}>{tr("Create")}</button>
          {error && <span role="alert" className="error small">{error}</span>}
        </div>
      }
    >
      {stories?.length === 0 && <p className="muted">{tr("Post a story first. Your old stories stay here so you can add them to highlights.")}</p>}
      <div className="archive-grid">
        {stories?.map((s) => (
          <button key={s.id} className={picked.includes(s.id) ? "arch on" : "arch"} onClick={() => toggle(s.id)}>
            <img src={s.thumb_url || s.url} alt="" />
            <span className="arch-date">{new Date(s.created_at).toLocaleDateString(locale)}</span>
            {picked.includes(s.id) && <span className="arch-check">{picked.indexOf(s.id) + 1}</span>}
          </button>
        ))}
      </div>
    </Modal>
  );
}
