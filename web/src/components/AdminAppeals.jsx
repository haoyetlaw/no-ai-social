import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { day, KIND_LABEL, REASON_LABEL } from "../lib/moderation";
import { toast } from "../lib/toast";
import { Files } from "./AdminReports";
import Avatar from "./Avatar";

const PAGE = 30;

/** Decisions people say were a mistake, longest waiting first. */
export default function Appeals({ onChanged }) {
  const [status, setStatus] = useState("open");
  const [list, setList] = useState(null);
  const [more, setMore] = useState(false);
  const page = useCallback((offset) => api(`/admin/appeals?status=${status}&offset=${offset}`), [status]);
  const load = useCallback(
    () => page(0).then((r) => { setList(r); setMore(r.length === PAGE); }).catch((e) => toast(e.message)),
    [page]
  );
  useEffect(() => {
    setList(null);
    load();
  }, [load]);
  const loadMore = () =>
    page(list.length)
      .then((r) => { setList((old) => [...old, ...r.filter((x) => !old.some((y) => y.id === x.id))]); setMore(r.length === PAGE); })
      .catch((e) => toast(e.message));
  return (
    <>
      <div className="row gap wrap admin-filters">
        {[["open", "Waiting"], ["answered", "Answered"]].map(([k, l]) => (
          <button key={k} className={status === k ? "chip on" : "chip"} aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>
        ))}
      </div>
      {!list && <div className="report-list" aria-hidden="true">{[0, 1].map((i) => <div key={i} className="card skeleton report-wait" />)}</div>}
      {list?.length === 0 && <div className="card center muted">{status === "open" ? "No appeals waiting." : "No answered appeals yet."}</div>}
      <div className="report-list">
        {list?.map((a) => <Appeal key={a.id} a={a} onDone={() => { load(); onChanged?.(); }} />)}
      </div>
      {more && <button className="btn load-more" onClick={loadMore}>Show more</button>}
    </>
  );
}

function Appeal({ a, onDone }) {
  const { user: me } = useAuth();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const answer = async (outcome) => {
    setBusy(true);
    try {
      await api(`/admin/appeals/${a.id}`, { method: "POST", body: { outcome, answer: text.trim() } });
      toast(outcome === "reversed" ? "Taken back" : "The decision stands");
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
      onDone();
    }
  };
  const mayDecide = a.kind !== "ban" || me.role === "admin";
  const undoes = [a.restorable && `put the ${a.target_type} back`, a.kind === "suspension" && "end the suspension", a.kind === "ban" && "lift the ban", a.kind === "warning" && "clear the warning", a.kind === "adults_only" && "show the post to everyone again"].filter(Boolean);
  return (
    <article className="card report" aria-label={`Appeal by ${a.username}`}>
      {a.preview_url && !(a.files?.length > 1) && a.files?.[0]?.type !== "video" && <img src={a.preview_url} alt="" className="report-img" />}
      <div className="grow stack-tight">
        <div className="row gap wrap report-head">
          <span className="pill warn">{KIND_LABEL[a.kind]}</span>
          <span className="pill">{REASON_LABEL[a.reason] || a.reason}</span>
          {a.others > 0 && <span className="pill">{a.others} other {a.others === 1 ? "decision" : "decisions"}</span>}
          <span className="grow" />
          <span className="muted tiny">appealed {timeAgo(a.appealed_at)} ago</span>
        </div>
        <div className="row gap wrap small">
          <Avatar user={a} size={24} /> <Link to={`/${a.username}`}>@{a.username}</Link>
          <span className="muted">Decided by @{a.decided_by || "deleted"} on {day(a.created_at)}{a.until && `, until ${day(a.until)}`}</span>
        </div>
        {a.excerpt && <div className="report-preview" tabIndex={0}>{a.excerpt}</div>}
        <Files list={a.files} />
        {a.message && <div className="small muted">They were told: “{a.message}”</div>}
        <div className="small appeal-words"><b>They say:</b> {a.appeal}</div>
        {a.outcome ? (
          <div className="muted small">{a.outcome === "reversed" ? "Taken back" : "Upheld"} by @{a.answered_by || "deleted"} {timeAgo(a.answered_at)} ago{a.answer && ` · ${a.answer}`}</div>
        ) : !mayDecide ? (
          <div className="muted small">An admin decides appeals against a ban.</div>
        ) : (
          <>
            {a.decided_by === me.username && <div className="muted small">You made this decision. If you can, let someone else look at it.</div>}
            <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Answer they'll read (optional)" aria-label="Answer they'll read" />
            <div className="row gap wrap report-actions">
              <button className="btn small" disabled={busy} onClick={() => answer("upheld")}>It stands</button>
              <button className="btn small primary" disabled={busy} onClick={() => answer("reversed")}>Take it back</button>
              {undoes.length > 0 && <span className="muted small">Taking it back will {undoes.join(" and ")}.</span>}
            </div>
          </>
        )}
      </div>
    </article>
  );
}
