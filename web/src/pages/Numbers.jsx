import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { describePost, timeAgo } from "../lib/format";
import { useTitle } from "../lib/nav";
import { tr, trn } from "../lib/tr";
import DayChart, { dayText, NumberTile } from "../components/DayChart";
import LoadError from "../components/LoadError";

const PERIODS = [[7, tr("7 days")], [28, tr("28 days")], [90, tr("90 days")]];

function Row({ post: p, views }) {
  const m = p.media[0];
  return (
    <li>
      <Link to={`/p/${p.id}`} className="numbers-row plain">
        <span className="numbers-thumb">{m ? <img src={m.thumb_url || m.url} alt="" loading="lazy" /> : <span aria-hidden="true">“</span>}</span>
        <span className="numbers-what">
          <span className="strong one-line">{p.title || p.caption || describePost(p)}</span>
          <span className="muted tiny">{trn(p.like_count, "{n} like", "{n} likes")} · {trn(p.comment_count, "{n} comment", "{n} comments")} · {timeAgo(p.created_at)}</span>
        </span>
        <b className="numbers-views">{trn(views, "{n} view", "{n} views")}</b>
      </Link>
    </li>
  );
}

/** How your posts are doing. Only you can open it, and it never says who viewed. */
export default function Numbers() {
  useTitle(tr("Your numbers"));
  const [days, setDays] = useState(28);
  const [n, setN] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    let live = true;
    setError("");
    api(`/me/numbers?days=${days}`).then((r) => live && setN(r)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [days]);
  useEffect(load, [load]);
  return (
    <div className="page narrow numbers">
      <h1 className="large-title">{tr("Your numbers")}</h1>
      <p className="muted small">{tr("Only you can see this. People are counted, not listed.")} <Link to="/help/your-numbers">{tr("What counts as a view?")}</Link></p>
      <div className="segmented full" role="group" aria-label={tr("How far back")}>
        {PERIODS.map(([d, label]) => <button key={d} className={d === days ? "on" : ""} aria-pressed={d === days} onClick={() => setDays(d)}>{label}</button>)}
      </div>
      {error && <LoadError message={error} onRetry={load} />}
      {!n && !error && <div className="page-loading" aria-busy="true" aria-label={tr("Loading")} />}
      {n && (
        <>
          <div className="tiles numbers-tiles">
            <NumberTile label={tr("Views")} value={n.views} />
            <NumberTile label={tr("Likes")} value={n.likes} />
            <NumberTile label={tr("Comments")} value={n.comments} />
            <NumberTile label={tr("New followers")} value={n.followers} />
          </div>
          <DayChart days={n.days} />
          {n.days[0].day < n.counting_since && <p className="muted tiny">{tr("Views have been counted since {date}. Earlier ones aren't in here.", { date: dayText(n.counting_since, { day: "numeric", month: "long", year: "numeric" }) })}</p>}
          <h2 className="numbers-head">{tr("Most viewed")}</h2>
          {n.posts.length ? <ol className="numbers-list">{n.posts.map((x) => <Row key={x.post.id} {...x} />)}</ol> : <p className="muted">{tr("No views in this time yet.")}</p>}
        </>
      )}
    </div>
  );
}
