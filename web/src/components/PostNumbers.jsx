import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { locale, tr } from "../lib/tr";
import DayChart, { dayText, NumberTile } from "./DayChart";
import LoadError from "./LoadError";
import Modal from "./Modal";

/** How one of your posts is doing. */
export default function PostNumbers({ p, onClose }) {
  const [n, setN] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api(`/posts/${p.id}/numbers`).then(setN).catch((e) => setError(e.message));
  }, [p.id]);
  useEffect(load, [load]);
  const video = p.kind === "video" || p.kind === "reel";
  return (
    <Modal title={tr("This post's numbers")} onClose={onClose} wide>
      {error && <LoadError message={error} onRetry={load} />}
      {!n && !error && <div className="page-loading" aria-busy="true" aria-label={tr("Loading")} />}
      {n && (
        <>
          <div className="tiles numbers-tiles">
            <NumberTile label={tr("Views")} value={n.views} />
            {video && <NumberTile label={tr("Watched to the end")} value={n.views ? (n.finished / n.views).toLocaleString(locale, { style: "percent" }) : "–"} />}
            <NumberTile label={tr("Likes")} value={n.likes} />
            <NumberTile label={tr("Comments")} value={n.comments} />
            <NumberTile label={tr("Reposts")} value={n.reposts} />
            <NumberTile label={tr("Shares")} value={n.shares} />
            <NumberTile label={tr("Saves")} value={n.saves} />
          </div>
          <DayChart days={n.days} />
          <p className="muted tiny">
            {n.posted < n.counting_since && <>{tr("Views have been counted since {date}. Earlier ones aren't in here.", { date: dayText(n.counting_since, { day: "numeric", month: "long", year: "numeric" }) })} </>}
            {tr("Only you can see this. People are counted, not listed.")}
          </p>
        </>
      )}
    </Modal>
  );
}
