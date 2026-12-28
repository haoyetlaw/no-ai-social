import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { locale, tr, trn } from "../lib/tr";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import LoadError from "./LoadError";
import Modal from "./Modal";
import { toast } from "./PostCard";
import { isGone, StoryViewer } from "./Stories";

const MOST = 150;
const pictureOf = (s) => s.thumb_url || s.url;
/** Addresses are signed anew each time, so only the part before the "?" says which file it is. */
const sameFile = (a, b) => !!a && !!b && a.split("?")[0] === b.split("?")[0];
const dayOf = (s) => new Date(s.created_at).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });

/** All your stories, newest first; null while loading. */
function useArchive() {
  const [stories, setStories] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api("/me/stories/archive").then(setStories).catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
    window.addEventListener("stories-changed", load);
    return () => window.removeEventListener("stories-changed", load);
  }, [load]);
  return { stories, error, load };
}

/** Highlights row on a profile. On your own, also a way into your old stories. */
export default function Highlights({ username, isMe }) {
  const [list, setList] = useState([]);
  const [open, setOpen] = useState(null);
  const [editing, setEditing] = useState(null); // "new", or {id, title, cover_url, stories}
  const [archive, setArchive] = useState(false);
  const load = useCallback(() => api(`/users/${username}/highlights`).then(setList).catch((e) => isGone(e) && setList([])), [username]);
  useEffect(() => {
    load();
    window.addEventListener("highlights-changed", load);
    return () => window.removeEventListener("highlights-changed", load);
  }, [load]);
  const play = async (h) => {
    try {
      const r = await api(`/highlights/${h.id}`);
      if (!r.stories.length) return isMe ? setEditing({ ...h, stories: [] }) : toast(tr("This highlight is empty"));
      const owner = await api(`/users/${username}`);
      setOpen({ user: owner, stories: r.stories.map((s) => ({ ...s, seen: true })), highlight: h });
    } catch (e) {
      toast(e.message);
    }
  };
  const remove = async (h) => {
    if (!(await ask(tr("Delete the highlight \"{title}\"?", { title: h.title }), { body: tr("The stories stay in your archive."), confirm: tr("Delete"), danger: true }))) return false;
    try {
      await api(`/highlights/${h.id}`, { method: "DELETE" });
      setOpen(null);
      load();
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  };
  if (!list.length && !isMe) return null;
  const menu = isMe && open && [
    { label: tr("Edit highlight"), icon: "pen", onClick: () => { setEditing({ ...open.highlight, stories: open.stories }); setOpen(null); } },
    { label: tr("Delete highlight"), icon: "trash", danger: true, onClick: () => remove(open.highlight) },
  ];
  return (
    <section className="highlights" aria-label={tr("Highlights|stories")}>
      {isMe && (
        <>
          <button type="button" className="hl" onClick={() => setEditing("new")} aria-label={tr("New highlight")}>
            <span className="hl-ring new"><Icon name="plus" size={28} stroke={1.5} /></span>
            <span>{tr("New")}</span>
          </button>
          <button type="button" className="hl" onClick={() => setArchive(true)} aria-label={tr("Story archive")}>
            <span className="hl-ring new"><Icon name="archive" size={28} stroke={1.5} /></span>
            <span>{tr("Archive|noun")}</span>
          </button>
        </>
      )}
      {list.map((h) => (
        <button type="button" className="hl" key={h.id} onClick={() => play(h)} title={h.title}>
          <span className="hl-ring">{h.cover_url ? <img src={h.cover_url} alt="" /> : null}</span>
          <span>{h.title}</span>
        </button>
      ))}
      {open && <StoryViewer groups={[open]} startStory={0} onClose={() => setOpen(null)} highlightMenu={menu || undefined} />}
      {editing && (
        <HighlightEditor
          highlight={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onDone={() => { setEditing(null); load(); }}
          onDelete={async () => (await remove(editing)) && setEditing(null)}
        />
      )}
      {archive && <Archive onClose={() => setArchive(false)} />}
    </section>
  );
}

/** Every story you've posted, by day. Only you see it. */
function Archive({ onClose }) {
  const { user } = useAuth();
  const { stories, error, load } = useArchive();
  const [open, setOpen] = useState(null); // {day, story}
  // Newest day first on the page. The player goes through the days as they happened.
  const days = useMemo(() => {
    const by = new Map();
    for (const s of stories || []) by.set(dayOf(s), [s, ...(by.get(dayOf(s)) || [])]);
    return [...by].map(([day, list]) => ({ day, list }));
  }, [stories]);
  const groups = useMemo(() => days.map((d) => ({ user, stories: d.list })).reverse(), [days, user]);
  return (
    <Modal title={tr("Story archive")} wide onClose={onClose}>
      <p className="muted small arch-why">{tr("Only you can see your old stories here. Open one to add it to a highlight or delete it.")}</p>
      {error && <LoadError message={error} onRetry={load} />}
      {stories?.length === 0 && <p className="muted">{tr("Your stories are kept here after their 24 hours.")}</p>}
      {days.map((d, k) => (
        <section key={d.day}>
          <h3 className="arch-day">{d.day}</h3>
          <div className="archive-grid">
            {d.list.map((s, i) => (
              <button key={s.id} className="arch" onClick={() => setOpen({ group: days.length - 1 - k, story: i })} aria-label={tr("Open story {i} from {day}", { i: i + 1, day: d.day })}>
                <img src={pictureOf(s)} alt="" loading="lazy" />
                {s.close_friends && <span className="arch-close"><Icon name="star" size={12} label={tr("Close friends")} /></span>}
              </button>
            ))}
          </div>
        </section>
      ))}
      {open && <StoryViewer groups={groups} startGroup={open.group} startStory={open.story} onClose={() => setOpen(null)} />}
    </Modal>
  );
}

/** Makes a highlight or changes one: its name, cover, stories and their order. */
function HighlightEditor({ highlight, onClose, onDone, onDelete }) {
  const { stories: archive, error: failed, load } = useArchive();
  const [items, setItems] = useState(highlight?.stories || []);
  const [title, setTitle] = useState(highlight?.title || "");
  const [cover, setCover] = useState(() => highlight?.stories.find((s) => sameFile(pictureOf(s), highlight.cover_url))?.id || null);
  const [at, setAt] = useState(null); // id of the picked one in the strip
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const spot = items.findIndex((s) => s.id === at);

  const toggle = (s) => {
    if (items.some((x) => x.id === s.id)) setItems(items.filter((x) => x.id !== s.id));
    else if (items.length < MOST) setItems([...items, s]);
  };
  const move = (by) => {
    const next = [...items];
    next.splice(spot + by, 0, ...next.splice(spot, 1));
    setItems(next);
  };
  const save = async () => {
    setBusy(true);
    setError("");
    const ids = items.map((s) => s.id);
    const picked = items.find((s) => s.id === cover);
    try {
      if (!highlight) await api("/highlights", { method: "POST", once: true, body: { title, story_ids: ids, cover_url: picked && pictureOf(picked) } });
      else {
        const before = highlight.stories.map((s) => s.id);
        await api(`/highlights/${highlight.id}`, {
          method: "PATCH",
          body: {
            title,
            add: ids.filter((id) => !before.includes(id)),
            remove: before.filter((id) => !ids.includes(id)),
            order: ids,
            // Without a pick, the first story is the cover, also when the old cover was taken out.
            cover_url: pictureOf(picked || items[0]),
          },
        });
      }
      onDone();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={highlight ? tr("Edit highlight") : tr("New highlight")}
      wide
      onClose={onClose}
      footer={
        <div className="row gap hl-foot">
          {highlight && <button className="btn danger" onClick={onDelete}>{tr("Delete")}</button>}
          {error && <span role="alert" className="error small">{error}</span>}
          <span className="grow" />
          <span className="muted small">{items.length}/{MOST}</span>
          <button className="btn primary" disabled={busy || !title.trim() || !items.length} onClick={save}>{highlight ? tr("Save") : tr("Create")}</button>
        </div>
      }
    >
      <input className="hl-name" aria-label={tr("Highlight name")} placeholder={tr("Name")} value={title} maxLength={30} onChange={(e) => setTitle(e.target.value)} />
      {items.length > 0 && (
        <>
          <p className="muted small">{tr("Tap a story to move it, take it out or make it the cover.")}</p>
          <div className="hl-strip" role="group" aria-label={tr("In this highlight")}>
            {items.map((s, k) => (
              <button key={s.id} className={s.id === at ? "arch on" : "arch"} aria-pressed={s.id === at} onClick={() => setAt(s.id === at ? null : s.id)} aria-label={(cover ? s.id === cover : k === 0) ? tr("Story {i}, the cover", { i: k + 1 }) : tr("Story {i}", { i: k + 1 })}>
                <img src={pictureOf(s)} alt="" />
                {(cover ? s.id === cover : k === 0) && <span className="arch-date">{tr("Cover")}</span>}
              </button>
            ))}
          </div>
          {spot >= 0 && (
            <div className="row gap hl-tools">
              <button className="btn small" disabled={spot === 0} onClick={() => move(-1)}>{tr("Move left")}</button>
              <button className="btn small" disabled={spot === items.length - 1} onClick={() => move(1)}>{tr("Move right")}</button>
              <button className="btn small" disabled={cover === at} onClick={() => setCover(at)}>{tr("Use as cover")}</button>
              <button className="btn small" onClick={() => toggle(items[spot])}>{tr("Take out")}</button>
            </div>
          )}
        </>
      )}
      <h3 className="arch-day">{tr("Your stories")}</h3>
      {failed && <LoadError message={failed} onRetry={load} />}
      {archive?.length === 0 && <p className="muted">{tr("Post a story first. Your old stories stay here so you can add them to highlights.")}</p>}
      <div className="archive-grid">
        {archive?.map((s) => {
          const n = items.findIndex((x) => x.id === s.id);
          return (
            <button key={s.id} className={n >= 0 ? "arch on" : "arch"} aria-pressed={n >= 0} aria-label={tr("Story from {day}", { day: dayOf(s) })} onClick={() => toggle(s)}>
              <img src={pictureOf(s)} alt="" loading="lazy" />
              <span className="arch-date">{new Date(s.created_at).toLocaleDateString(locale)}</span>
              {n >= 0 && <span className="arch-check">{n + 1}</span>}
            </button>
          );
        })}
      </div>
      {items.some((s) => s.close_friends) && <p className="muted small">{trn(items.filter((s) => s.close_friends).length, "{n} of these is for close friends. Others won't see it here either.", "{n} of these are for close friends. Others won't see them here either.")}</p>}
    </Modal>
  );
}
