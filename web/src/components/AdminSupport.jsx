import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { live } from "../lib/live";
import { count, timeAgo } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import Avatar from "./Avatar";
import Icon from "./Icon";
import HelpText from "./HelpText";
import { ask } from "./Dialogs";
import { toast } from "./PostCard";
import { CATEGORIES, CATEGORY_LABEL, StatusPill, Thread } from "../pages/Support";

const PRIORITY = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
const VIEWS = [
  ["active", "Inbox"],
  ["open", "Open"],
  ["pending", "Waiting on them"],
  ["resolved", "Solved"],
  ["closed", "Closed"],
  ["all", "All"],
];

const hours = (h) => (h == null ? "–" : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${h.toFixed(1)} h` : `${Math.round(h / 24)} days`);

/** The support queue: filters, a list of tickets, and the selected ticket beside it. */
export function SupportDesk() {
  const [params, setParams] = useSearchParams();
  const open = params.get("ticket");
  const [view, setView] = useState("active");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState("");
  const [category, setCategory] = useState("");
  const [q, setQ] = useState("");
  const query = useDebounced(q, 250);
  const [list, setList] = useState(null);
  const [stats, setStats] = useState(null);

  const load = useCallback(() => {
    const p = new URLSearchParams({ status: view, assignee, priority, category, q: query });
    api(`/admin/support?${p}`).then((r) => setList(r.items)).catch((e) => toast(e.message));
    api("/admin/support/stats").then(setStats).catch(() => {});
  }, [view, assignee, priority, category, query]);
  useEffect(() => {
    load();
    return live.on((ev) => ev.type === "support" && load());
  }, [load]);
  const select = (id) => setParams(id ? { tab: "support", ticket: id } : { tab: "support" });

  return (
    <>
      {stats && (
        <div className="tiles support-tiles">
          <Tile label="Waiting on the team" value={stats.open} sub={stats.unassigned ? `${stats.unassigned} not assigned` : "All assigned"} />
          <Tile label="High priority" value={stats.high_priority} sub="Open or waiting" />
          <Tile label="First reply (median)" text={hours(stats.median_first_response_hours)} sub={`90% within ${hours(stats.p90_first_response_hours)}, last 30 days`} />
          <Tile label="Solved this week" value={stats.resolved_7d} sub={`${stats.new_7d} new this week`} />
          <Tile label="Said it helped" text={stats.rated ? `${Math.round((stats.helpful / stats.rated) * 100)}%` : "–"} sub={stats.rated ? `${stats.rated} ratings, last 30 days` : "No ratings yet"} />
        </div>
      )}
      <div className="row gap admin-filters support-filters">
        <div className="seg small" role="tablist" aria-label="Ticket status">
          {VIEWS.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={view === k} className={view === k ? "on" : ""} onClick={() => setView(k)}>{label}</button>
          ))}
        </div>
        <input className="grow" type="search" placeholder="Search #number, subject, username or email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search tickets" />
        <select value={assignee} onChange={(e) => setAssignee(e.target.value)} aria-label="Assigned to">
          <option value="">Anyone</option>
          <option value="me">Assigned to me</option>
          <option value="none">Not assigned</option>
        </select>
        <select value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority">
          <option value="">Any priority</option>
          {Object.entries(PRIORITY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Topic">
          <option value="">Any topic</option>
          {CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </div>
      <div className={open ? "desk has-open" : "desk"}>
        <div className="desk-list" role="group" aria-label="Tickets">
          {list === null &&
            Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="desk-row" aria-hidden><span className="skeleton sk-line" /><span className="skeleton sk-line" style={{ height: 10 }} /></div>
            ))}
          {list?.length === 0 && (
            <div className="card center muted">
              <Icon name="inbox" size={28} />
              <p>{view === "active" ? "Inbox zero. Nobody is waiting on the team." : "No tickets here."}</p>
            </div>
          )}
          {list?.map((t) => (
            <button key={t.id} className={`desk-row${open === t.id ? " on" : ""}${t.status === "open" ? " unanswered" : ""}`} onClick={() => select(t.id)}>
              <div className="row gap">
                {t.priority !== "normal" && <span className={`prio prio-${t.priority}`}>{PRIORITY[t.priority]}</span>}
                <b className="grow ellipsis">{t.subject}</b>
                <span className="muted tiny">{timeAgo(t.last_at || t.updated_at)}</span>
              </div>
              <div className="muted small ellipsis">{t.last_from_staff ? "You: " : ""}{t.preview}</div>
              <div className="row gap tiny muted">
                <span>#{t.number}</span>
                <span>{t.requester ? `@${t.requester}` : `${t.guest_email} (guest)`}</span>
                <span>{CATEGORY_LABEL[t.category]}</span>
                <span className="grow" />
                <span>{t.assignee ? `→ ${t.assignee}` : "Unassigned"}</span>
                <StatusPill status={t.status} staff />
              </div>
            </button>
          ))}
        </div>
        {open && <TicketDesk key={open} id={open} onClose={() => select(null)} onChanged={load} />}
      </div>
    </>
  );
}

function Tile({ label, value, text, sub }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className="tile-value">{text ?? count(value)}</div>
      {sub && <div className="muted tiny">{sub}</div>}
    </div>
  );
}

function TicketDesk({ id, onClose, onChanged }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  const [after, setAfter] = useState("pending");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState([]);
  const load = useCallback(() => api(`/admin/support/${id}`).then(setD).catch((e) => setError(e.message)), [id]);
  useEffect(() => {
    load();
    api("/admin/support/replies").then(setSaved).catch(() => {});
    return live.on((ev) => ev.type === "support" && ev.ticket === id && load());
  }, [id, load]);

  const patch = async (b) => {
    try {
      await api(`/admin/support/${id}`, { method: "PATCH", body: b });
      load();
      onChanged();
    } catch (e) {
      toast(e.message);
    }
  };
  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/admin/support/${id}/messages`, { method: "POST", body: { body, internal, status: internal ? undefined : after } });
      setBody("");
      setInternal(false);
      load();
      onChanged();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
    }
  };
  const [naming, setNaming] = useState(null);
  const saveReply = async () => {
    if (!naming?.trim()) return;
    try {
      const r = await api("/admin/support/replies", { method: "POST", body: { title: naming, body } });
      setSaved((s) => [...s, r].sort((a, b) => a.title.localeCompare(b.title)));
      setNaming(null);
      toast("Saved reply added");
    } catch (e) {
      toast(e.message);
    }
  };
  const dropReply = async (r) => {
    if (!(await ask(`Delete the saved reply “${r.title}”?`, { confirm: "Delete", danger: true }))) return;
    await api(`/admin/support/replies/${r.id}`, { method: "DELETE" }).catch((e) => toast(e.message));
    setSaved((s) => s.filter((x) => x.id !== r.id));
  };

  if (error) return <section className="desk-pane card"><p className="error">{error}</p></section>;
  if (!d) return <section className="desk-pane card" aria-busy="true"><span className="skeleton sk-line" /><div className="skeleton" style={{ height: 200, borderRadius: 12, marginTop: 16 }} /></section>;
  const t = d.ticket;
  const r = d.requester;
  const name = r?.display_name || r?.username || t.guest_name || "there";
  return (
    <section className="desk-pane card" aria-label={`Ticket #${t.number}`}>
      <div className="row gap">
        <button className="btn small desk-back" onClick={onClose}><Icon name="back" size={16} /> Tickets</button>
        <span className="muted small">#{t.number} · opened {timeAgo(t.created_at)} ago</span>
        <span className="grow" />
        <button className="icon-btn plain hide-mobile" aria-label="Close ticket view" onClick={onClose}><Icon name="close" size={18} /></button>
      </div>
      <h2 className="desk-subject">{t.subject}</h2>
      <div className="row gap desk-controls">
        <label className="small">Status{" "}
          <select value={t.status} onChange={(e) => patch({ status: e.target.value })}>
            <option value="open">Open</option>
            <option value="pending">Waiting on them</option>
            <option value="resolved">Solved</option>
            <option value="closed">Closed</option>
          </select>
        </label>
        <label className="small">Priority{" "}
          <select value={t.priority} onChange={(e) => patch({ priority: e.target.value })}>
            {Object.entries(PRIORITY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <label className="small">Topic{" "}
          <select value={t.category} onChange={(e) => patch({ category: e.target.value })}>
            {CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        {t.assignee_id ? (
          <button className="btn small" onClick={() => patch({ assignee: "none" })}>Unassign</button>
        ) : (
          <button className="btn small" onClick={() => patch({ assignee: "me" })}>Assign to me</button>
        )}
      </div>

      <div className="desk-body">
        <div className="desk-convo">
          <Thread messages={d.messages} staffView />
          <form className="ticket-reply desk-reply" onSubmit={send}>
            <div className="seg small full" role="tablist" aria-label="Reply or note">
              <button type="button" className={!internal ? "on" : ""} onClick={() => setInternal(false)}><Icon name="send" size={14} /> Reply to {name}</button>
              <button type="button" className={internal ? "on" : ""} onClick={() => setInternal(true)}><Icon name="note" size={14} /> Internal note</button>
            </div>
            {saved.length > 0 && !internal && (
              <div className="saved-replies" aria-label="Saved replies">
                {saved.map((s) => (
                  <span key={s.id} className="chip">
                    <button type="button" className="btn link small" onClick={() => setBody((b) => (b ? `${b}\n\n${s.body}` : s.body).replaceAll("{name}", name))}>{s.title}</button>
                    <button type="button" className="icon-btn plain" aria-label={`Delete saved reply ${s.title}`} onClick={() => dropReply(s)}><Icon name="close" size={12} /></button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              rows={5}
              required
              maxLength={5000}
              className={internal ? "is-note" : ""}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={internal ? "Only the team sees this" : `Write to ${name}. **bold**, - lists and [links](/help) work.`}
              aria-label={internal ? "Internal note" : "Reply"}
            />
            <div className="row gap wrap">
              {!internal && body.trim() && naming === null && (
                <button type="button" className="btn link small" onClick={() => setNaming(body.split("\n")[0].slice(0, 60))}>Save as a saved reply</button>
              )}
              {naming !== null && (
                <span className="row gap">
                  <input value={naming} onChange={(e) => setNaming(e.target.value)} maxLength={80} aria-label="Saved reply name" placeholder="Name" style={{ width: 180 }} />
                  <button type="button" className="btn small" onClick={saveReply}>Save</button>
                  <button type="button" className="btn link small" onClick={() => setNaming(null)}>Cancel</button>
                </span>
              )}
              <span className="grow" />
              {!internal && (
                <label className="small">Then{" "}
                  <select value={after} onChange={(e) => setAfter(e.target.value)}>
                    <option value="pending">wait for their answer</option>
                    <option value="resolved">mark as solved</option>
                    <option value="open">keep open</option>
                    <option value="closed">close</option>
                  </select>
                </label>
              )}
              <button className="btn primary small" disabled={busy || !body.trim()}>{busy ? "Sending…" : internal ? "Add note" : "Send reply"}</button>
            </div>
            {!internal && <p className="muted tiny">{t.user_id ? "They'll get a notification in the app." : `We'll email ${t.guest_email} a private link to read it.`}</p>}
          </form>
        </div>

        <aside className="desk-side" aria-label="About the person">
          <h3 className="admin-sub">Requester</h3>
          {r ? (
            <div className="stack-tight">
              <Link to={`/admin?tab=users&user=${encodeURIComponent(r.username)}`} className="row gap plain">
                <Avatar user={r} size={36} />
                <span className="grow">
                  <b>{r.display_name || r.username}</b>
                  <span className="muted small"> @{r.username}</span>
                </span>
              </Link>
              {!t.user_id && <p className="tiny muted">Wrote as a guest from {t.guest_email}, which matches this account.</p>}
              <dl className="desk-facts small">
                <dt>Email</dt><dd>{r.email || "none"} {r.email && (r.email_verified ? <span className="pill ok">verified</span> : <span className="pill warn">unverified</span>)}</dd>
                <dt>Account</dt><dd>{r.status === "banned" ? <span className="pill bad">Suspended</span> : "Active"}</dd>
                <dt>Joined</dt><dd>{new Date(r.created_at).toLocaleDateString()}</dd>
                <dt>Posts</dt><dd>{count(r.posts)}</dd>
                <dt>Open reports</dt><dd>{r.open_reports}</dd>
              </dl>
            </div>
          ) : (
            <p className="small">{t.guest_name || "A guest"} · {t.guest_email}<br /><span className="muted tiny">No account uses this email.</span></p>
          )}
          {t.context && (
            <>
              <h3 className="admin-sub">Device</h3>
              <p className="tiny muted desk-context">{t.context}</p>
            </>
          )}
          {d.other_tickets.length > 0 && (
            <>
              <h3 className="admin-sub">Other tickets</h3>
              <ul className="desk-others small">
                {d.other_tickets.map((o) => (
                  <li key={o.id}>
                    <Link to={`/admin?tab=support&ticket=${o.id}`}>#{o.number} {o.subject}</Link> <StatusPill status={o.status} staff />
                  </li>
                ))}
              </ul>
            </>
          )}
          {t.helpful !== null && (
            <>
              <h3 className="admin-sub">Their rating</h3>
              <p className="small">{t.helpful ? <><Icon name="thumbUp" size={14} /> Solved it</> : <><Icon name="thumbDown" size={14} /> Didn't help</>}</p>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- Help articles

const HELP_CATEGORIES = [
  ["getting-started", "Getting started"],
  ["account", "Your account"],
  ["privacy", "Privacy"],
  ["posting", "Posting"],
  ["messages", "Messages"],
  ["human", "Human badges and AI rules"],
  ["safety", "Safety and reporting"],
];

const BLANK = { title: "", slug: "", summary: "", body: "", category: "getting-started", is_faq: false, published: true };

/** Write and organise help articles, and see what people searched for and didn't find. */
export function HelpEditor() {
  const [list, setList] = useState(null);
  const [insights, setInsights] = useState(null);
  const [editing, setEditing] = useState(null);
  const load = useCallback(() => {
    api("/admin/help").then(setList).catch((e) => toast(e.message));
    api("/admin/help/insights").then(setInsights).catch(() => {});
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const remove = async (a) => {
    if (!(await ask(`Delete “${a.title}”?`, { body: "Links to it will stop working. Unpublish it instead to keep it as a draft.", confirm: "Delete", danger: true }))) return;
    await api(`/admin/help/${a.id}`, { method: "DELETE" }).catch((e) => toast(e.message));
    load();
  };
  const toggle = async (a, field) => {
    await api(`/admin/help/${a.id}`, { method: "PATCH", body: { [field]: !a[field] } }).catch((e) => toast(e.message));
    load();
  };

  if (editing) return <ArticleForm initial={editing} onDone={() => { setEditing(null); load(); }} />;
  return (
    <>
      <div className="row gap">
        <p className="muted small grow">Articles show on the <Link to="/help">Help page</Link>. Turn on FAQ to list one under Common questions.</p>
        <button className="btn primary small" onClick={() => setEditing(BLANK)}><Icon name="plus" size={16} /> New article</button>
      </div>
      {insights && (insights.missed.length > 0 || insights.top.length > 0) && (
        <div className="help-insights">
          <div className="card pad">
            <h3 className="admin-sub">Searched and found nothing</h3>
            {insights.missed.length === 0 ? <p className="muted small">Every search found something.</p> : (
              <ul className="query-list">
                {insights.missed.map((m) => (
                  <li key={m.query}>
                    <span className="grow">“{m.query}”</span>
                    <span className="muted small">{m.count}×</span>
                    <button className="btn link small" onClick={() => setEditing({ ...BLANK, title: m.query[0].toUpperCase() + m.query.slice(1) })}>Write it</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="card pad">
            <h3 className="admin-sub">Top searches, last 30 days</h3>
            <ul className="query-list">
              {insights.top.map((m) => <li key={m.query}><span className="grow">“{m.query}”</span><span className="muted small">{m.count}×</span></li>)}
            </ul>
          </div>
        </div>
      )}
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
        <table className="data-table full">
          <thead>
            <tr><th>Article</th><th>Section</th><th>Views</th><th>Helpful</th><th>FAQ</th><th>Live</th><th><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {list === null && <tr><td colSpan={7}><span className="skeleton sk-line" /></td></tr>}
            {list?.map((a) => {
              const votes = a.helpful_yes + a.helpful_no;
              return (
                <tr key={a.id}>
                  <td>
                    <b>{a.title}</b>
                    <div className="muted tiny">/help/{a.slug}</div>
                  </td>
                  <td className="small">{HELP_CATEGORIES.find(([k]) => k === a.category)?.[1]}</td>
                  <td>{count(a.views)}</td>
                  <td className="small">{votes ? <span className={a.helpful_yes / votes < 0.6 ? "pill warn" : "pill ok"}>{Math.round((a.helpful_yes / votes) * 100)}% of {votes}</span> : <span className="muted">–</span>}</td>
                  <td><input type="checkbox" checked={a.is_faq} onChange={() => toggle(a, "is_faq")} aria-label={`Show ${a.title} in FAQs`} /></td>
                  <td><input type="checkbox" checked={a.published} onChange={() => toggle(a, "published")} aria-label={`Publish ${a.title}`} /></td>
                  <td className="row gap">
                    <button className="btn small" onClick={() => setEditing(a)}>Edit</button>
                    <button className="btn small danger" onClick={() => remove(a)} aria-label={`Delete ${a.title}`}><Icon name="trash" size={14} /></button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ArticleForm({ initial, onDone }) {
  const [a, setA] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const set = (k) => (e) => setA({ ...a, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    const body = { title: a.title, summary: a.summary, body: a.body, category: a.category, is_faq: a.is_faq, published: a.published };
    if (a.slug) body.slug = a.slug;
    try {
      await api(a.id ? `/admin/help/${a.id}` : "/admin/help", { method: a.id ? "PATCH" : "POST", body });
      toast(a.id ? "Article saved" : "Article added");
      onDone();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card pad help-form" onSubmit={save}>
      <div className="row gap">
        <h2 className="grow">{a.id ? "Edit article" : "New article"}</h2>
        <button type="button" className="btn small" onClick={onDone}>Cancel</button>
      </div>
      <label className="field"><span>Title or question</span><input required minLength={3} maxLength={140} value={a.title} onChange={set("title")} /></label>
      <div className="row gap wrap">
        <label className="field grow"><span>Link <span className="muted">(left empty, made from the title)</span></span><input value={a.slug} onChange={set("slug")} placeholder="how-to-reset-your-password" pattern="[a-z0-9]+(-[a-z0-9]+)*" /></label>
        <label className="field"><span>Section</span>
          <select value={a.category} onChange={set("category")}>{HELP_CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
      </div>
      <label className="field"><span>One-line summary</span><input maxLength={300} value={a.summary} onChange={set("summary")} /></label>
      <div className="row gap">
        <span className="strong small grow">Article</span>
        <div className="seg small">
          <button type="button" className={!preview ? "on" : ""} onClick={() => setPreview(false)}>Write</button>
          <button type="button" className={preview ? "on" : ""} onClick={() => setPreview(true)}>Preview</button>
        </div>
      </div>
      {preview ? (
        <div className="help-preview"><HelpText text={a.body} /></div>
      ) : (
        <textarea required rows={14} maxLength={20000} value={a.body} onChange={set("body")} aria-label="Article text" placeholder={"Plain text. ## for a heading, - for a bullet, **bold**, [link text](/settings)."} />
      )}
      <div className="row gap wrap">
        <label className="row gap small"><input type="checkbox" checked={a.is_faq} onChange={set("is_faq")} /> Show in Common questions</label>
        <label className="row gap small"><input type="checkbox" checked={a.published} onChange={set("published")} /> Published</label>
        <span className="grow" />
        <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}
