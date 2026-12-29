import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { announce } from "../lib/a11y";
import { useAuth } from "../lib/auth";
import { nameOf } from "../lib/format";
import { useTitle } from "../lib/nav";
import { retryable } from "../lib/sending";
import { toast } from "../lib/toast";
import { tr, trn } from "../lib/tr";
import Avatar from "../components/Avatar";
import { ask } from "../components/Dialogs";
import HumanBadge from "../components/HumanBadge";
import LoadError from "../components/LoadError";
import Menu from "../components/Menu";
import { EditSeries } from "../components/Series";
import { VideoRow } from "./Explore";
import ReportModal from "../components/ReportModal";
import { signedIn } from "../lib/join";
import NotFound from "./NotFound";

/** A series with all its videos. Its author can rename it, change the order and take videos out. */
export default function SeriesPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [got, setGot] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  const [reporting, setReporting] = useState(false);
  const load = useCallback(() => {
    let live = true;
    setGot(null);
    setError(null);
    api(`/series/${id}`).then((r) => live && setGot(r)).catch((e) => live && setError(e));
    return () => { live = false; };
  }, [id]);
  useEffect(load, [load]);
  useTitle(got?.series.title);
  if (error && retryable(error)) return <div className="page narrow"><LoadError message={error.message} onRetry={load} /></div>;
  if (error) return <NotFound title={tr("This series isn't here")} text={tr("The link may be broken, or the series may have been deleted.")} />;
  if (!got) return <div className="page narrow"><div className="page-loading" aria-busy="true" aria-label={tr("Loading")} /></div>;

  const { series, author, posts } = got;
  const mine = author.id === user?.id;
  const setOrder = async (next) => {
    setGot({ ...got, posts: next });
    try {
      setGot(await api(`/series/${id}`, { method: "PATCH", body: { post_ids: next.map((p) => p.id) } }));
      return true;
    } catch (e) {
      setGot(got);
      toast(e.message);
      return false;
    }
  };
  const move = async (i, d) => {
    const next = [...posts];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    if (await setOrder(next)) announce(tr("Moved to place {n} of {n2}", { n: i + d + 1, n2: posts.length }));
  };
  const takeOut = async (p) => {
    if (await setOrder(posts.filter((x) => x.id !== p.id))) toast(tr("Taken out of the series"));
  };
  const remove = async () => {
    if (!(await ask(tr("Delete this series?"), { body: tr("Its videos stay on your profile."), confirm: tr("Delete"), danger: true }))) return;
    try {
      await api(`/series/${id}`, { method: "DELETE" });
      toast(tr("Series deleted"));
      navigate(`/${author.username}?tab=series`, { replace: true });
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <div className="page narrow series-page">
      <header>
        <div className="row gap">
          <h1 className="large-title grow">{series.title}</h1>
          <Menu
            items={mine
              ? [{ label: tr("Edit series"), onClick: () => setEditing(true) }, { label: tr("Delete series"), danger: true, onClick: remove }]
              : [{ label: tr("Report"), danger: true, onClick: () => signedIn(tr("report series")) && setReporting(true) }]}
          />
        </div>
        <div className="row gap series-by">
          <Link to={`/${author.username}`} className="row gap plain"><Avatar user={author} size={28} /><span className="strong">{nameOf(author)}<HumanBadge user={author} size={13} /></span></Link>
          <span className="muted small">{trn(posts.length, "{n} video", "{n} videos")}</span>
        </div>
        {series.description && <p className="series-about">{series.description}</p>}
      </header>
      {posts.length ? (
        <ol className="series-list">
          {posts.map((p, i) => (
            <li key={p.id}>
              <span className="series-n">{i + 1}</span>
              <VideoRow p={p} />
              {p.draft && <span className="pill">{tr("Draft")}</span>}
              {mine && (
                <Menu
                  label={tr("Options for {title}", { title: p.title })}
                  items={[
                    i > 0 && { label: tr("Move up"), onClick: () => move(i, -1) },
                    i < posts.length - 1 && { label: tr("Move down"), onClick: () => move(i, 1) },
                    { label: tr("Take out of the series"), onClick: () => takeOut(p) },
                  ]}
                />
              )}
            </li>
          ))}
        </ol>
      ) : (
        <div className="empty"><div className="strong">{tr("No videos in it yet")}</div><div className="muted">{tr("Pick this series when you upload a video, or from the menu of one you already posted.")}</div></div>
      )}
      {reporting && <ReportModal who={author} targetType="series" targetId={series.id} onClose={() => setReporting(false)} />}
      {editing && <EditSeries series={series} onClose={() => setEditing(false)} onSaved={setGot} />}
    </div>
  );
}
