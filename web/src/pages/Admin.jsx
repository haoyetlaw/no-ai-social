import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { count, timeAgo } from "../lib/format";
import Avatar from "../components/Avatar";
import HumanBadge from "../components/HumanBadge";
import { Thumb } from "../components/PostMedia";
import { toast } from "../components/PostCard";
import { Content, OverviewMore, Site, UserDetail } from "../components/AdminExtra";
import { ask } from "../components/Dialogs";
import { AdminBadges } from "../components/Badges";
import { Attention, EmailLog, Security, WeekRow, usePulse } from "../components/AdminSecurity";
import { SecondStepNudge } from "../components/SecondStep";
import { HelpEditor, SupportDesk } from "../components/AdminSupport";

const TABS = [
  ["overview", "Overview"],
  ["support", "Support"],
  ["reports", "Reports"],
  ["ai", "AI disputes"],
  ["users", "Users"],
  ["badges", "Badges"],
  ["content", "Content"],
  ["ads", "Ads"],
  ["security", "Security"],
  ["email", "Email"],
  ["log", "Audit log"],
  ["help", "Help articles"],
  ["site", "Site"],
];

/** Small counts on tabs that have work waiting. */
function badgeFor(tab, pulse) {
  const a = pulse?.attention;
  if (!a) return 0;
  return { support: a.open_tickets, reports: a.open_reports, ai: a.ai_disputes, email: a.failed_emails_7d, badges: a.badge_requests, security: a.config_warnings }[tab] || 0;
}

export default function Admin() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") || (params.get("user") ? "users" : params.get("ticket") ? "support" : "overview");
  const [pulse, reloadPulse] = usePulse();
  useEffect(() => {
    reloadPulse();
  }, [tab, reloadPulse]);
  // The tabs scroll sideways on small screens: bring the open one into view.
  const tabsRef = useRef(null);
  const loaded = !!pulse;
  useEffect(() => {
    const row = tabsRef.current;
    const on = row?.querySelector(".active");
    if (on) row.scrollTo({ left: on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2 });
  }, [tab, loaded]);
  return (
    <div className="page admin">
      <h1 className="large-title">Admin</h1>
      <div className="tabs left admin-tabs" role="tablist" aria-label="Admin sections" ref={tabsRef}>
        {TABS.map(([k, label]) => {
          const n = badgeFor(k, pulse);
          return (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "tab active" : "tab"} onClick={() => setParams({ tab: k })}>
              {label}
              {n > 0 && <span className={k === "security" ? "tab-badge soft" : "tab-badge"} aria-label={`${n} waiting`}>{n > 99 ? "99+" : n}</span>}
            </button>
          );
        })}
      </div>
      {tab === "overview" && <Overview pulse={pulse} />}
      {tab === "security" && <Security />}
      {tab === "email" && <EmailLog />}
      {tab === "reports" && <Reports />}
      {tab === "ai" && <AiDisputes />}
      {tab === "users" && <Users initial={params.get("user") || ""} initialVerified={params.get("verified") || ""} />}
      {tab === "badges" && <AdminBadges onChanged={reloadPulse} />}
      {tab === "ads" && <Ads />}
      {tab === "content" && <Content />}
      {tab === "log" && <Log />}
      {tab === "site" && <Site />}
      {tab === "support" && <SupportDesk />}
      {tab === "help" && <HelpEditor />}
    </div>
  );
}

function Tile({ label, value, sub }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className="tile-value">{count(value)}</div>
      {sub && <div className="muted tiny">{sub}</div>}
    </div>
  );
}

/** Daily counts as thin bars with a hover tooltip and a table view. One series, so no legend. */
function BarChart({ title, data }) {
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);
  const W = 560, H = 180, padL = 32, padB = 22, padT = 10;
  const max = Math.max(1, ...data.map((d) => d.count));
  // A top tick whose half is a whole number, so every gridline label is an integer.
  const nice = max <= 4 ? 4 : max <= 10 ? Math.ceil(max / 2) * 2 : Math.ceil(max / 10) * 10;
  const slot = (W - padL) / data.length;
  const barW = Math.max(4, slot - 2); // 2px surface gap between bars
  const y = (v) => padT + (H - padT - padB) * (1 - v / nice);
  const short = (d) => d.slice(5).replace("-", "/");
  return (
    <figure className="chart">
      <figcaption className="row">
        <b className="grow">{title}</b>
        <button className="btn link tiny" onClick={() => setTable(!table)}>{table ? "Show chart" : "Show table"}</button>
      </figcaption>
      {table ? (
        <table className="data-table">
          <thead><tr><th>Day</th><th>Count</th></tr></thead>
          <tbody>{data.map((d) => <tr key={d.day}><td>{d.day}</td><td>{d.count}</td></tr>)}</tbody>
        </table>
      ) : (
        <div className="chart-wrap">
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title}, last 14 days`}>
            {[0, nice / 2, nice].map((t) => (
              <g key={t}>
                <line x1={padL} x2={W} y1={y(t)} y2={y(t)} className="grid" />
                <text x={padL - 6} y={y(t) + 4} className="axis" textAnchor="end">{t}</text>
              </g>
            ))}
            {data.map((d, i) => {
              const x = padL + i * slot + (slot - barW) / 2;
              const top = y(d.count);
              const h = Math.max(0, H - padB - top);
              const r = Math.min(4, barW / 2, h);
              return (
                <g key={d.day} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                  <rect x={padL + i * slot} y={padT} width={slot} height={H - padT - padB} fill="transparent" />
                  {h > 0 && (
                    <path
                      className={hover === i ? "bar hot" : "bar"}
                      d={`M${x},${H - padB} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${H - padB} Z`}
                    />
                  )}
                  {(i % 2 === 1 || data.length <= 7) && <text x={x + barW / 2} y={H - 6} className="axis" textAnchor="middle">{short(d.day)}</text>}
                </g>
              );
            })}
            <line x1={padL} x2={W} y1={H - padB} y2={H - padB} className="baseline" />
          </svg>
          {hover !== null && (
            <div className="tooltip" style={{ left: `${Math.min(88, Math.max(12, ((padL + hover * slot + slot / 2) / W) * 100))}%` }}>
              <div className="tiny muted">{data[hover].day}</div>
              <b>{data[hover].count}</b>
            </div>
          )}
        </div>
      )}
    </figure>
  );
}

function Overview({ pulse }) {
  const [s, setS] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api("/admin/stats").then(setS).catch((e) => setError(e.message));
  }, []);
  if (error) return <p className="error">{error}</p>;
  if (!s) return <p className="muted">Loading…</p>;
  const ctr = s.ad_impressions ? `${((s.ad_clicks / s.ad_impressions) * 100).toFixed(1)}% click rate` : "No impressions yet";
  return (
    <>
      <SecondStepNudge />
      <Attention pulse={pulse} />
      <WeekRow pulse={pulse} />
      <h2 className="admin-sub">All time</h2>
      <div className="tiles">
        <Tile label="Users" value={s.total_users} sub={`${s.new_users_7d} new this week`} />
        <Tile label="Active today" value={s.daily_active} sub={`${s.monthly_active} this month`} />
        <Tile label="Posts" value={s.posts} sub={`${s.posts_24h} in the last day`} />
        <Tile label="Live stories" value={s.stories_live} />
        <Tile label="Messages today" value={s.messages_24h} sub={`${s.live_connections} connected now`} />
        <Tile label="Open reports" value={s.open_reports} sub={s.open_reports ? <Link to="/admin?tab=reports">Review</Link> : "All clear"} />
        <Tile label="Support tickets" value={pulse?.attention?.open_tickets ?? 0} sub={pulse?.attention?.open_tickets ? <Link to="/admin?tab=support">Answer</Link> : "Nobody waiting"} />
        <Tile label="Banned users" value={s.banned_users} />
        <Tile label="Ad impressions" value={s.ad_impressions} sub={ctr} />
      </div>
      <div className="charts">
        <BarChart title="Sign-ups per day" data={s.signups_by_day} />
        <BarChart title="Posts per day" data={s.posts_by_day} />
      </div>
      <OverviewMore BarChart={BarChart} />
    </>
  );
}

const REASON_LABEL = {
  ai_generated: "AI-generated", spam: "Spam", scam: "Scam", nudity: "Nudity", hate: "Hate", violence: "Violence",
  harassment: "Harassment", false_information: "False info", self_harm: "Self-harm", other: "Other",
};

function targetLink(r) {
  if (r.target_type === "post") return `/p/${r.target_id}`;
  if (r.target_owner) return `/${r.target_owner}`;
  return null;
}

function Reports() {
  const [status, setStatus] = useState("open");
  const [list, setList] = useState(null);
  const load = useCallback(() => api(`/admin/reports?status=${status}`).then(setList).catch((e) => toast(e.message)), [status]);
  useEffect(() => {
    setList(null);
    load();
  }, [load]);
  const act = async (r, action) => {
    if (action === "ban" && !(await ask(`Remove this and ban @${r.target_owner}?`, { body: "They'll be signed out everywhere and can't sign back in until unbanned.", confirm: "Remove and ban", danger: true }))) return;
    try {
      await api(`/admin/reports/${r.id}/resolve`, { method: "POST", body: { action } });
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <>
      <div className="row gap">
        {["open", "actioned", "dismissed"].map((s) => (
          <button key={s} className={status === s ? "chip on" : "chip"} onClick={() => setStatus(s)}>{s[0].toUpperCase() + s.slice(1)}</button>
        ))}
      </div>
      {list?.length === 0 && <div className="card center muted">No {status} reports.</div>}
      <div className="report-list">
        {list?.map((r) => {
          const link = targetLink(r);
          return (
            <div key={r.id} className="card report">
              {r.preview_url && <img src={r.preview_url} alt="" className="report-img" />}
              <div className="grow stack-tight">
                <div className="row gap">
                  <span className="pill">{REASON_LABEL[r.reason] || r.reason}</span>
                  <span className="muted small">{r.target_type} by {r.target_owner ? `@${r.target_owner}` : "unknown"}</span>
                  {r.open_on_target > 1 && <span className="pill warn">{r.open_on_target} reports</span>}
                  <span className="grow" />
                  <span className="muted tiny">{timeAgo(r.created_at)} ago · from @{r.reporter || "deleted"}</span>
                </div>
                {r.preview && <div className="report-preview">{r.preview}</div>}
                {r.details && <div className="muted small">“{r.details}”</div>}
                {r.evidence_url && <a className="small" href={r.evidence_url} target="_blank" rel="noreferrer">Open the {{ image: "photo", video: "video", audio: "voice message" }[r.evidence_type]} the reporter shared</a>}
                {status === "open" && (
                  <div className="row gap">
                    {link && <Link className="btn small" to={link} target="_blank">Open</Link>}
                    <button className="btn small" onClick={() => act(r, "dismiss")}>Dismiss</button>
                    {r.target_type !== "user" && <button className="btn small danger-solid" onClick={() => act(r, "remove")}>Remove</button>}
                    <button className="btn small danger-solid" onClick={() => act(r, "ban")}>{r.target_type === "user" ? "Ban user" : "Remove and ban"}</button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

function Users({ initial, initialVerified }) {
  const [q, setQ] = useState(initial);
  const [status, setStatus] = useState("");
  const [role, setRole] = useState("");
  const [verified, setVerified] = useState(initialVerified);
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const load = useCallback(
    () => api(`/admin/users?q=${encodeURIComponent(q)}&status=${status}&role=${role}&verified=${verified}`).then(setList).catch((e) => toast(e.message)),
    [q, status, role, verified]
  );
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);
  const update = async (u, body, confirmText) => {
    if (confirmText && !(await ask(confirmText, { confirm: "Continue", danger: true }))) return;
    try {
      await api(`/admin/users/${u.id}`, { method: "PATCH", body });
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  const setVouched = async (u, on) => {
    try {
      await api(`/admin/users/${u.id}/vouched`, { method: on ? "POST" : "DELETE" });
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <>
      <div className="row gap">
        <input className="grow" aria-label="Search users" placeholder="Search username, name, email or phone" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 380 }} />
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Everyone</option>
          <option value="active">Active</option>
          <option value="banned">Banned</option>
        </select>
        <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="">Any role</option>
          <option value="admin">Admins</option>
          <option value="user">Members</option>
        </select>
        <select value={verified} onChange={(e) => setVerified(e.target.value)} aria-label="Email">
          <option value="">Any email</option>
          <option value="yes">Verified email</option>
          <option value="no">Unverified email</option>
        </select>
      </div>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
        <table className="data-table full">
          <thead>
            <tr><th>User</th><th>Contact</th><th>Posts</th><th>Reports</th><th>Joined</th><th>Last seen</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {list?.map((u) => (
              <tr key={u.id}>
                <td><Link to={`/${u.username}`} className="row gap plain"><Avatar user={u} size={28} /> <span><b>{u.username}</b><HumanBadge user={u} size={13} />{u.role === "admin" && <span className="pill">admin</span>}<br /><span className="muted tiny">{u.display_name}</span></span></Link></td>
                <td className="small">
                  {u.email || u.phone || "—"}
                  {u.email && !u.email_verified && <span className="pill warn" title="Email not verified">unverified</span>}
                  {u.google_linked && <span className="pill" title="Signs in with Google">G</span>}
                </td>
                <td>{u.post_count}</td>
                <td>{u.report_count}</td>
                <td className="small">{new Date(u.created_at).toLocaleDateString()}</td>
                <td className="small">{u.last_seen ? `${timeAgo(u.last_seen)} ago` : "—"}</td>
                <td>{u.status === "banned" ? <span className="pill bad">⛔ Banned</span> : <span className="pill ok">✓ Active</span>}</td>
                <td className="nowrap">
                  <button className="btn small primary" onClick={() => setOpen(u.id)}>Details</button>{" "}
                  {u.status === "banned" ? (
                    <button className="btn small" onClick={() => update(u, { status: "active" })}>Unban</button>
                  ) : (
                    <button className="btn small danger-solid" onClick={() => update(u, { status: "banned" }, `Ban @${u.username}? They will be logged out everywhere.`)}>Ban</button>
                  )}{" "}
                  <button className="btn small" onClick={() => setVouched(u, !u.vouched)}>{u.vouched ? "Remove badge" : "Grant badge"}</button>{" "}
                  <button className="btn small" onClick={() => update(u, { role: u.role === "admin" ? "user" : "admin" }, u.role === "admin" ? `Remove admin from @${u.username}?` : `Make @${u.username} an admin?`)}>
                    {u.role === "admin" ? "Remove admin" : "Make admin"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list?.length === 0 && <p className="muted center">No users found.</p>}
      </div>
      {open && <UserDetail id={open} onClose={() => setOpen(null)} onChanged={load} />}
    </>
  );
}

const EMPTY_AD = { advertiser: "", headline: "", body: "", media_url: "", media_type: "image", cta_label: "Learn more", cta_url: "https://", surfaces: ["feed", "reels"] };

function Ads() {
  const [list, setList] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const load = () => api("/admin/ads").then(setList).catch((e) => toast(e.message));
  useEffect(() => {
    load();
  }, []);
  const save = async () => {
    setError("");
    try {
      const body = { ...form };
      delete body.id;
      if (form.id) await api(`/admin/ads/${form.id}`, { method: "PATCH", body });
      else await api("/admin/ads", { method: "POST", body });
      setForm(null);
      load();
    } catch (e) {
      setError(e.message);
    }
  };
  const toggle = async (a) => {
    await api(`/admin/ads/${a.id}`, { method: "PATCH", body: { active: !a.active } });
    load();
  };
  const remove = async (a) => {
    if (!(await ask(`Delete the ad "${a.headline}"?`, { body: "Its numbers go with it.", confirm: "Delete", danger: true }))) return;
    await api(`/admin/ads/${a.id}`, { method: "DELETE" });
    load();
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const surface = (s) => (e) => setForm({ ...form, surfaces: e.target.checked ? [...form.surfaces, s] : form.surfaces.filter((x) => x !== s) });
  return (
    <>
      <p className="muted small">
        Each login gets its own pattern: the first ad appears 3 to 6 posts in (never first), then one every 20 to 50 posts or reels.
      </p>
      {!form && <button className="btn primary" onClick={() => setForm(EMPTY_AD)}>New ad</button>}
      {form && (
        <div className="card stack ad-form">
          <div className="grid2">
            <label>Advertiser<input value={form.advertiser} onChange={set("advertiser")} /></label>
            <label>Headline<input value={form.headline} onChange={set("headline")} /></label>
          </div>
          <label>Text<textarea rows={2} value={form.body} onChange={set("body")} /></label>
          <div className="grid2">
            <label>Image or video URL<input value={form.media_url || ""} onChange={set("media_url")} placeholder="https://… or /media/…" /></label>
            <label>Media type<select value={form.media_type} onChange={set("media_type")}><option value="image">Image</option><option value="video">Video</option></select></label>
            <label>Button text<input value={form.cta_label} onChange={set("cta_label")} /></label>
            <label>Link<input value={form.cta_url} onChange={set("cta_url")} /></label>
          </div>
          <div className="row gap small">
            Show in: <label className="check"><input type="checkbox" checked={form.surfaces.includes("feed")} onChange={surface("feed")} /> Home feed</label>
            <label className="check"><input type="checkbox" checked={form.surfaces.includes("reels")} onChange={surface("reels")} /> Reels</label>
          </div>
          <div className="row gap">
            <button className="btn primary" onClick={save}>{form.id ? "Save" : "Create"}</button>
            <button className="btn" onClick={() => setForm(null)}>Cancel</button>
            {error && <span className="error small">{error}</span>}
          </div>
        </div>
      )}
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
        <table className="data-table full">
          <thead><tr><th>Ad</th><th>Where</th><th>Impressions</th><th>Clicks</th><th>Click rate</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {list?.map((a) => (
              <tr key={a.id}>
                <td><b>{a.headline}</b><br /><span className="muted tiny">{a.advertiser}</span></td>
                <td className="small">{a.surfaces.join(", ")}</td>
                <td>{count(a.impressions)}</td>
                <td>{count(a.clicks)}</td>
                <td>{a.impressions ? `${((a.clicks / a.impressions) * 100).toFixed(1)}%` : "—"}</td>
                <td>{a.active ? <span className="pill ok">● Running</span> : <span className="pill">❚❚ Paused</span>}</td>
                <td className="nowrap">
                  <button className="btn small" onClick={() => toggle(a)}>{a.active ? "Pause" : "Run"}</button>{" "}
                  <button className="btn small" onClick={() => setForm({ ...EMPTY_AD, ...a })}>Edit</button>{" "}
                  <button className="btn small danger-solid" onClick={() => remove(a)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list?.length === 0 && <p className="muted center">No ads yet.</p>}
      </div>
    </>
  );
}

function Log() {
  const [list, setList] = useState(null);
  useEffect(() => {
    api("/admin/actions").then(setList).catch((e) => toast(e.message));
  }, []);
  return (
    <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
      <table className="data-table full">
        <thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Target</th><th>Note</th></tr></thead>
        <tbody>
          {list?.map((a) => (
            <tr key={a.id}>
              <td className="small nowrap">{new Date(a.created_at).toLocaleString()}</td>
              <td>@{a.admin || "deleted"}</td>
              <td>{a.action.replaceAll("_", " ")}</td>
              <td className="small mono">{a.target_type} {a.target_id.slice(0, 8)}</td>
              <td className="small">{a.note}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list?.length === 0 && <p className="muted center">Nothing yet.</p>}
    </div>
  );
}

const AI_REASON = { image: "AI image", video: "AI video", text: "AI text", deepfake: "Deepfake", other: "Other" };

function AiDisputes() {
  const [list, setList] = useState(null);
  const load = useCallback(() => api("/admin/ai-disputes").then(setList).catch((e) => toast(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const decide = async (d, verdict) => {
    if (verdict === "ai" && !(await ask(`Remove this post by @${d.post.author.username} as AI-made?`, { body: "The post is taken down and the author is told why.", confirm: "Remove", danger: true }))) return;
    try {
      await api(`/admin/posts/${d.post.id}/ai-verdict`, { method: "POST", body: { verdict } });
      setList((l) => l.filter((x) => x.post.id !== d.post.id));
    } catch (e) {
      toast(e.message);
    }
  };
  if (!list) return <p className="muted">Loading…</p>;
  if (!list.length) return <div className="card center"><h3>No disputes</h3><p className="muted">Posts that 3 or more people flag as AI-made show up here.</p></div>;
  return (
    <div className="dispute-list">
      {list.map((d) => (
        <div key={d.post.id} className="card dispute">
          <Link to={`/p/${d.post.id}`} className="plain dispute-thumb"><Thumb post={d.post} /></Link>
          <div className="grow stack">
            <div><Link to={`/${d.post.author.username}`} className="strong plain">@{d.post.author.username}</Link><HumanBadge user={d.post.author} size={13} /> <span className="muted small">· {Object.values(d.reasons).reduce((a, b) => a + b, 0)} flags</span></div>
            {d.post.ai_status !== "disputed" && <div className="muted tiny">Not marked as disputed: some flags come from new accounts, or people whose flags were often wrong. Only you see this.</div>}
            <div className="row gap wrap">{Object.entries(d.reasons).map(([k, n]) => <span key={k} className="pill">{AI_REASON[k] || k} × {n}</span>)}</div>
            {d.post.caption && <div className="small ellipsis2">{d.post.caption}</div>}
            {d.post.ai_response ? <blockquote className="ai-response"><span className="tiny muted">Creator says</span>{d.post.ai_response}</blockquote> : <div className="muted tiny">The creator hasn't answered yet.</div>}
            <div className="row gap">
              <button className="btn primary small" onClick={() => decide(d, "human")}>Made by a person</button>
              <button className="btn small danger-solid" onClick={() => decide(d, "ai")}>AI-made: remove</button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
