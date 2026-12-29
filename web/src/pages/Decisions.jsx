import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { live } from "../lib/live";
import { day, REASON_TEXT } from "../lib/moderation";
import { tr } from "../lib/tr";
import Icon from "../components/Icon";
import { RowsSkeleton } from "../components/Skeleton";

const THING = { post: tr("post"), comment: tr("comment|noun"), story: tr("story"), series: tr("series"), message: tr("message") };

function headline(d) {
  const thing = THING[d.target_type];
  const why = tr("because of {reason}", { reason: REASON_TEXT[d.reason] || REASON_TEXT.other });
  if (d.kind === "removal") return tr("We removed your {thing} {why}.", { thing: thing || tr("content"), why });
  if (d.kind === "adults_only") return tr("We decided that your post is only for adults {why}. People under 18 and visitors don't see it.", { why });
  const also = thing ? ` ${tr("We also removed your {thing}.", { thing })}` : "";
  if (d.kind === "warning") return tr("You got a warning {why}.", { why }) + also;
  if (d.kind === "suspension") return tr("Your account was suspended until {until} {why}.", { until: day(d.until), why }) + also;
  return tr("Your account was banned {why}.", { why }) + also;
}

/** One decision, with a way to appeal it. `send` passes the words on. */
function Decision({ d, send }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await send(text.trim());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const over = d.kind === "suspension" && !d.reversed_at && new Date(d.until) < new Date();
  return (
    <article className="card stack-tight decision">
      <div className="row gap wrap">
        <b className="grow">{headline(d)}</b>
        {d.reversed_at ? <span className="pill ok">{tr("Taken back")}</span> : over && <span className="pill">{tr("Over")}</span>}
      </div>
      <span className="muted tiny">{day(d.created_at)}</span>
      {d.excerpt && <blockquote className="report-preview">{d.excerpt}</blockquote>}
      {d.message && <p className="small"><b>{tr("A moderator wrote:")}</b> {d.message}</p>}
      {d.appeal && <p className="small"><b>{tr("Your appeal:")}</b> {d.appeal}</p>}
      {d.appeal && !d.outcome && !d.reversed_at && <p className="muted small">{tr("A person on our team will read it. The answer shows up here.")}</p>}
      {d.outcome && <p className="small"><b>{d.outcome === "reversed" ? tr("You were right, and we took this back.") : tr("We looked again, and the decision stands.")}</b> {d.answer}</p>}
      {d.can_appeal && !open && <div><button className="btn small" onClick={() => setOpen(true)}>{tr("Appeal this")}</button></div>}
      {d.can_appeal && open && (
        <form className="stack" onSubmit={submit}>
          <label>{tr("Why was this a mistake?")}
            <textarea rows={4} minLength={10} maxLength={2000} required autoFocus value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <p className="muted small">{tr("You can appeal each decision once.")}</p>
          <div className="row gap">
            <button className="btn primary small" disabled={busy || text.trim().length < 10}>{tr("Send appeal")}</button>
            <button type="button" className="btn small" onClick={() => setOpen(false)}>{tr("Cancel")}</button>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
        </form>
      )}
    </article>
  );
}

/** Everything moderators decided about you. */
export function MyDecisions() {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const { setUser } = useAuth();
  const load = useCallback(async () => {
    try {
      setList(await api("/me/decisions"));
      await api("/me/decisions/seen", { method: "POST" });
      setUser((u) => u && { ...u, new_decisions: 0 });
    } catch (e) {
      setError(e.message);
    }
  }, [setUser]);
  useEffect(() => {
    load();
    return live.on((ev) => ev.type === "decision" && load());
  }, [load]);
  return (
    <div className="page narrow support-page">
      <h1 className="large-title">{tr("Account status")}</h1>
      <p className="muted small">{tr("What our moderators decided about your posts, messages and account.")}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!list && !error && <RowsSkeleton />}
      {list?.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Icon name="ok" size={40} stroke={1.4} /></div>
          <p className="strong">{tr("Everything is fine")}</p>
          <p>{tr("Nothing of yours was removed, and there are no warnings.")}</p>
        </div>
      )}
      <div className="report-list">
        {list?.map((d) => <Decision key={d.id} d={d} send={async (text) => { await api(`/me/decisions/${d.id}/appeal`, { method: "POST", body: { text } }); load(); }} />)}
      </div>
    </div>
  );
}

/** For someone who can't sign in: one decision, opened with the key from the log in page or an email. */
export function AppealPage() {
  const [params] = useSearchParams();
  const path = `/appeals/${encodeURIComponent(params.get("key") || "none")}`;
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => api(path).then(setD).catch((e) => setError(e.message)), [path]);
  useEffect(() => {
    load();
  }, [load]);
  return (
    <div className="page narrow support-page">
      <h1 className="large-title">{tr("Account status")}</h1>
      {error && <p className="error" role="alert">{tr("{error}. Try logging in to get a new one, or <a>write to us</a>.", { error, a: (c) => <Link to="/support/new?category=appeal">{c}</Link> })}</p>}
      {d && <Decision d={d} send={async (text) => { await api(path, { method: "POST", body: { text } }); load(); }} />}
    </div>
  );
}

/** Across the top of the app while there's a decision they haven't read, or a suspension. */
export function DecisionBanner() {
  const { user } = useAuth();
  if (!user.new_decisions && !user.suspended_until) return null;
  return (
    <div className="verify-bar decision-bar" role="status">
      <Icon name="shieldAlert" size={16} />
      <span>
        {user.suspended_until ? tr("Your account is suspended until {suspended_until}. You can read, but not post or write.", { suspended_until: day(user.suspended_until) }) : tr("There's news about something you posted or about your account.")}
      </span>
      <Link className="btn small" to="/support/decisions">{tr("See why")}</Link>
    </div>
  );
}
