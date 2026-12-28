import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { duration } from "../lib/format";
import { isEnter } from "../lib/keys";
import { toast } from "../lib/toast";
import { tr, trn } from "../lib/tr";
import HumanBadge from "./HumanBadge";
import Icon from "./Icon";
import LoadError from "./LoadError";
import Modal from "./Modal";

const CHANGED = "series-changed";
export const seriesChanged = () => window.dispatchEvent(new Event(CHANGED));

/** Someone's series, or null while they load. */
function useSeriesOf(username) {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api(`/users/${username}/series`).then(setList).catch((e) => setError(e.message));
  }, [username]);
  useEffect(load, [load]);
  return { list, setList, error, load };
}

/** Pick one of your series or start a new one. `value` is { id, title } or null. */
export function SeriesPicker({ value, onChange }) {
  const { user } = useAuth();
  const { list, setList, error, load } = useSeriesOf(user.username);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const start = async () => {
    setBusy(true);
    setProblem("");
    try {
      const made = await api("/series", { method: "POST", body: { title: name } });
      setList([made, ...(list || [])]);
      setName("");
      onChange(made);
    } catch (e) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (error) return <LoadError message={error} onRetry={load} />;
  return (
    <>
      {list?.length > 0 && (
        <select aria-label={tr("Series")} value={value?.id || ""} onChange={(e) => onChange(list.find((x) => x.id === e.target.value) || null)}>
          <option value="">{tr("Not in a series")}</option>
          {list.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
        </select>
      )}
      <div className="row gap">
        <input className="grow" aria-label={tr("Name of a new series")} placeholder={tr("Name of a new series")} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => isEnter(e) && name.trim() && !busy && start()} />
        <button className="btn small" disabled={busy || !name.trim()} onClick={start}>{tr("Start it")}</button>
      </div>
      {problem && <p role="alert" className="error small">{problem}</p>}
    </>
  );
}

/** Puts a video that's already posted in a series, or takes it out. */
export function SeriesModal({ p, onClose }) {
  const [was, setWas] = useState(undefined);
  const [value, setValue] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api(`/posts/${p.id}/series`).then((r) => { setWas(r?.series || null); setValue(r?.series || null); }).catch((e) => setError(e.message));
  }, [p.id]);
  useEffect(load, [load]);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await api(`/posts/${p.id}/series`, { method: "POST", body: { series_id: value?.id || null } });
      seriesChanged();
      toast(value ? tr("Added to {title}", { title: value.title }) : tr("Taken out of the series"));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={tr("Series")}
      onClose={onClose}
      footer={
        <div className="row gap">
          <span className="grow" />
          <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className="btn primary" disabled={busy || was === undefined || value?.id === was?.id} onClick={save}>{tr("Save")}</button>
        </div>
      }
    >
      <p className="muted small">{tr("Videos in a series play one after the other. A video can be in one series.")}</p>
      {was !== undefined && <SeriesPicker value={value} onChange={setValue} />}
      {error && (was === undefined ? <LoadError message={error} onRetry={load} /> : <p role="alert" className="error small">{error}</p>)}
    </Modal>
  );
}

/** Name and describe a series, new or not. */
export function EditSeries({ series, onClose, onSaved }) {
  const [title, setTitle] = useState(series?.title || "");
  const [description, setDescription] = useState(series?.description || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await api(series ? `/series/${series.id}` : "/series", { method: series ? "PATCH" : "POST", body: { title, description } }));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={series ? tr("Edit series") : tr("New series")}
      onClose={onClose}
      footer={
        <div className="row gap">
          <span className="grow" />
          <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className="btn primary" disabled={busy || !title.trim()} onClick={save}>{tr("Save")}</button>
        </div>
      }
    >
      <input autoFocus aria-label={tr("Name")} placeholder={tr("Name")} value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
      <textarea aria-label={tr("Description (optional)")} placeholder={tr("Description (optional)")} rows={3} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
      {error && <p role="alert" className="error small">{error}</p>}
    </Modal>
  );
}

/** A series in a grid. `author` says whose it is, where that isn't clear. */
export function SeriesCard({ series: x, author }) {
  return (
    <Link to={`/series/${x.id}`} className="series-card plain">
      <span className="series-cover">
        {x.cover_url ? <img src={x.cover_url} alt="" loading="lazy" /> : <Icon name="video" size={30} />}
        <span className="thumb-len">{trn(x.count, "{n} video", "{n} videos")}</span>
      </span>
      <span className="strong series-name">{x.title}</span>
      {author && <span className="muted small">{author.username} <HumanBadge user={author} size={11} /></span>}
    </Link>
  );
}

/** The Series tab of a profile. */
export function SeriesTab({ username, mine }) {
  const { list, error, load } = useSeriesOf(username);
  const [making, setMaking] = useState(false);
  if (error) return <LoadError message={error} onRetry={load} />;
  if (!list) return <div className="page-loading" aria-busy="true" aria-label={tr("Loading")} />;
  return (
    <>
      {mine && list.length > 0 && <div className="row series-new"><span className="grow" /><button className="btn small" onClick={() => setMaking(true)}><Icon name="plus" size={14} stroke={2.4} /> {tr("New series")}</button></div>}
      {!list.length && (
        <div className="empty">
          <div className="strong">{tr("No series yet")}</div>
          {mine && <div className="muted">{tr("Group long videos that belong together, in the order to watch them.")}</div>}
          {mine && <div className="row center first-post"><button className="btn primary" onClick={() => setMaking(true)}>{tr("New series")}</button></div>}
        </div>
      )}
      <div className="series-grid">
        {list.map((x) => (
          <SeriesCard key={x.id} series={x} />
        ))}
      </div>
      {making && <EditSeries onClose={() => setMaking(false)} onSaved={load} />}
    </>
  );
}

/* ---------- on the watch page ---------- */

/** The series a video is in: undefined while loading, null for none, or { series, posts, at, next }. */
export function useSeries(id) {
  const [got, setGot] = useState(undefined);
  useEffect(() => {
    let live = true;
    const load = () => api(`/posts/${id}/series`).then((r) => live && setGot(r)).catch(() => live && setGot(null));
    load();
    window.addEventListener(CHANGED, load);
    return () => {
      live = false;
      window.removeEventListener(CHANGED, load);
    };
  }, [id]);
  if (!got) return got;
  const at = got.posts.findIndex((p) => p.id === id);
  return { ...got, at, next: got.posts.slice(at + 1).find((p) => !p.draft) };
}

/** Under the title: which part this is. */
export function SeriesLine({ s }) {
  if (!s) return null;
  return (
    <div className="series-line">
      <Icon name="video" size={16} />
      <span><Link to={`/series/${s.series.id}`} className="plain strong">{s.series.title}</Link> · {tr("Part {n} of {total}", { n: s.at + 1, total: s.posts.length })}</span>
    </div>
  );
}

/** Beside the player: every part, with this one marked. */
export function SeriesParts({ s }) {
  if (!s) return null;
  return (
    <nav className="series-box" aria-label={tr("Videos in {title}", { title: s.series.title })}>
      <Link to={`/series/${s.series.id}`} className="plain strong">{s.series.title}</Link>
      <ol>
        {s.posts.map((p, i) => (
          <li key={p.id}>
            <Link to={`/p/${p.id}`} className={i === s.at ? "series-part plain on" : "series-part plain"} aria-current={i === s.at ? "page" : undefined}>
              <span className="series-n">{i + 1}</span>
              <img src={p.media[0]?.thumb_url || ""} alt="" loading="lazy" />
              <span className="series-part-text"><span className="one-line">{p.title}</span><span className="muted tiny">{p.draft ? tr("Draft") : duration(p.media[0]?.duration_ms)}</span></span>
            </Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}
