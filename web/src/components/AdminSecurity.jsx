import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { count, timeAgo } from "../lib/format";
import Icon from "./Icon";
import { toast } from "./PostCard";

/** Loads /admin/pulse once for the tab badges, the attention strip and the week row. */
export function usePulse() {
  const [pulse, setPulse] = useState(null);
  const load = useCallback(() => api("/admin/pulse").then(setPulse).catch(() => {}), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, [load]);
  return [pulse, load];
}

/** What an admin should look at first. Each item links to the tab that deals with it. */
export function Attention({ pulse }) {
  if (!pulse) return null;
  const a = pulse.attention;
  const items = [
    [a.urgent_tickets, "urgent ticket", "urgent tickets", "support", "support"],
    [a.open_tickets - (a.urgent_tickets || 0), "ticket waiting for a reply", "tickets waiting for a reply", "support", "ticket"],
    [a.open_reports, "open report", "open reports", "reports", "flag"],
    [a.ai_disputes, "AI dispute to settle", "AI disputes to settle", "ai", "sparkles"],
    [a.failed_uploads_24h, "upload failed today", "uploads failed today", "content", "alert"],
    [a.stuck_uploads, "video stuck converting", "videos stuck converting", "content", "alert"],
    [a.failed_emails_7d, "email failed to send", "emails failed to send", "email", "mail"],
    [a.config_warnings, "setup warning", "setup warnings", "security", "shieldAlert"],
  ].filter(([n]) => n > 0);
  if (!items.length) {
    return (
      <div className="attention clear" role="status">
        <Icon name="ok" size={18} /> <span>Nothing needs you right now. Tickets, reports, disputes, uploads and email are all clear.</span>
      </div>
    );
  }
  return (
    <div className="attention" role="group" aria-label="Needs attention">
      <b className="attention-head">Needs attention</b>
      {items.map(([n, one, many, tab, icon]) => (
        <Link key={one} className="attention-item" to={`/admin?tab=${tab}`}>
          <Icon name={icon} size={16} />
          <b>{count(n)}</b> {n === 1 ? one : many}
        </Link>
      ))}
    </div>
  );
}

function Delta({ now, prev }) {
  if (!prev && !now) return <span className="delta flat">no change</span>;
  if (!prev) return <span className="delta up"><Icon name="up" size={13} /> new this week</span>;
  const pct = Math.round(((now - prev) / prev) * 100);
  if (pct === 0) return <span className="delta flat">same as last week</span>;
  return (
    <span className={pct > 0 ? "delta up" : "delta down"}>
      <Icon name={pct > 0 ? "up" : "downRight"} size={13} /> {Math.abs(pct)}% vs last week
    </span>
  );
}

/** Seven days against the seven before, for the numbers that show the site's health. */
export function WeekRow({ pulse }) {
  if (!pulse) return null;
  const rows = [
    ["Sign-ups", pulse.signups],
    ["Posts", pulse.posts],
    ["Comments", pulse.comments],
    ["Messages", pulse.messages],
    ["Reports", pulse.reports],
  ];
  return (
    <section className="week-row" aria-label="This week">
      {rows.map(([label, v]) => (
        <div key={label} className="week-cell">
          <span className="muted small">{label} this week</span>
          <b className="week-value">{count(v.this_week)}</b>
          <Delta now={v.this_week} prev={v.last_week} />
        </div>
      ))}
    </section>
  );
}

const LEVEL = { ok: ["ok", "Fine"], warn: ["alert", "Worth fixing"], bad: ["shieldAlert", "Fix before launch"] };

/** How the site is set up: test mode, secrets, Google, email, HTTPS, admins. */
export function Security() {
  const [s, setS] = useState(null);
  useEffect(() => {
    api("/admin/security").then(setS).catch((e) => toast(e.message));
  }, []);
  if (!s) return <p className="muted">Loading…</p>;
  const order = { bad: 0, warn: 1, ok: 2 };
  const checks = [...s.checks].sort((a, b) => order[a.level] - order[b.level]);
  const bad = checks.filter((c) => c.level === "bad").length;
  const PROVIDER = {
    google: { live: "Live", simulated: "Simulated (test mode)", off: "Off" },
    email: { smtp: "Sending", recorded: "Recorded only, not sent" },
    sms: { simulated: "Simulated (test mode)", off: "Off" },
  };
  return (
    <div className="stack gap-lg">
      <div className={`security-summary ${bad ? "bad" : "ok"}`}>
        <Icon name={bad ? "shieldAlert" : "shield"} size={22} />
        <div>
          <b>{bad ? `${bad} thing${bad > 1 ? "s" : ""} to fix before real people use the site` : "Ready for real people"}</b>
          <div className="small muted">Settings live in the server's .env file. docs/OPERATIONS.md explains each one.</div>
        </div>
      </div>

      <ul className="check-list">
        {checks.map((c) => (
          <li key={c.title} className={`check ${c.level}`}>
            <span className="check-icon" title={LEVEL[c.level][1]}><Icon name={LEVEL[c.level][0]} size={18} /></span>
            <div>
              <b>{c.title}</b>
              <div className="small muted">{c.detail}</div>
            </div>
          </li>
        ))}
      </ul>

      <div className="security-grid">
        <section className="card pad">
          <h3 className="settings-sub">Sign-in methods</h3>
          <dl className="facts">
            <dt>Email and password</dt><dd>On</dd>
            <dt>Google</dt><dd>{PROVIDER.google[s.providers.google]}</dd>
            <dt>Email delivery</dt><dd>{PROVIDER.email[s.providers.email]}</dd>
            <dt>Phone codes (SMS)</dt><dd>{PROVIDER.sms[s.providers.sms]}</dd>
          </dl>
        </section>
        <section className="card pad">
          <h3 className="settings-sub">Accounts</h3>
          <dl className="facts">
            <dt>Verified emails</dt><dd>{count(s.counts.verified)}</dd>
            <dt>Unverified emails</dt><dd>{s.counts.unverified ? <Link to="/admin?tab=users&verified=no">{count(s.counts.unverified)}</Link> : 0}</dd>
            <dt>Linked to Google</dt><dd>{count(s.counts.google)}</dd>
            <dt>Signed in today</dt><dd>{count(s.counts.sessions_24h)} sessions</dd>
            <dt>Banned</dt><dd>{count(s.counts.banned)}</dd>
          </dl>
        </section>
      </div>

      <section className="card pad">
        <h3 className="settings-sub">Admins ({s.admins.length})</h3>
        <table className="data-table full">
          <thead><tr><th>Admin</th><th>Email</th><th>Second step</th><th>Last seen</th></tr></thead>
          <tbody>
            {s.admins.map((a) => (
              <tr key={a.id}>
                <td><Link to={`/admin?tab=users&user=${a.username}`}><b>@{a.username}</b></Link></td>
                <td className="small">{a.email || "—"} {a.email && (a.email_verified ? <span className="pill ok">verified</span> : <span className="pill warn">unverified</span>)}</td>
                <td className="small">{a.second_step ? <span className="pill ok">on</span> : <span className="pill warn">off</span>}</td>
                <td className="small">{a.last_seen ? `${timeAgo(a.last_seen)} ago` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

const KIND = { verify_email: "Confirm email", password_reset: "Password reset" };
const STATUS = { sent: ["ok", "Sent"], logged: ["", "Recorded"], queued: ["", "Sending"], failed: ["bad", "Failed"] };

/** Every email the site sent (or, without a provider, recorded). */
export function EmailLog() {
  const [status, setStatus] = useState("");
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [test, setTest] = useState(null);
  const load = useCallback(() => api(`/admin/emails?status=${status}`).then(setList).catch((e) => toast(e.message)), [status]);
  useEffect(() => {
    load();
  }, [load]);
  const runTest = async () => {
    setTest({ busy: true });
    try {
      setTest(await api("/admin/email/test", { method: "POST" }));
    } catch (e) {
      setTest({ ok: false, error: e.message });
    }
  };
  return (
    <>
      <div className="row gap wrap">
        {[["", "All"], ["sent", "Sent"], ["logged", "Recorded"], ["failed", "Failed"]].map(([k, label]) => (
          <button key={k} className={status === k ? "chip on" : "chip"} onClick={() => setStatus(k)}>{label}</button>
        ))}
        <span className="grow" />
        <button className="btn small" onClick={runTest} disabled={test?.busy}>
          <Icon name="refresh" size={14} /> Check email settings
        </button>
        <button className="btn small" onClick={load}>Refresh</button>
      </div>
      {test && !test.busy && (
        <p className={test.ok ? "dev-note ok-note" : "dev-note"}>
          {test.ok ? "Connected and signed in to the email server. Emails will go out." : `Can't send email: ${test.error}`}
        </p>
      )}
      {list?.length === 0 && <div className="card center muted">No emails yet.</div>}
      {list && list.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
          <table className="data-table full">
            <thead><tr><th>To</th><th>What</th><th>Status</th><th>When</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.map((e) => (
                <FragmentRow key={e.id} e={e} open={open === e.id} toggle={() => setOpen(open === e.id ? null : e.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function FragmentRow({ e, open, toggle }) {
  const [cls, label] = STATUS[e.status] || ["", e.status];
  return (
    <>
      <tr>
        <td><b className="small">{e.to_email}</b>{e.username && <div className="muted tiny">@{e.username}</div>}</td>
        <td className="small">{KIND[e.kind] || e.kind}</td>
        <td><span className={`pill ${cls}`}>{label}</span>{e.error && <div className="error tiny">{e.error}</div>}</td>
        <td className="small">{timeAgo(e.created_at)} ago</td>
        <td><button className="btn link small" onClick={toggle}>{open ? "Hide" : "Show"}</button></td>
      </tr>
      {open && (
        <tr className="email-body-row">
          <td colSpan={5}>
            <div className="small"><b>{e.subject}</b></div>
            <pre className="email-body">{e.body}</pre>
          </td>
        </tr>
      )}
    </>
  );
}
