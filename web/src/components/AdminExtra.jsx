import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { countryName } from "../lib/countries";
import { useAuth } from "../lib/auth";
import { copyText } from "../lib/clipboard";
import { count, timeAgo } from "../lib/format";
import { day, KIND_LABEL as DECISION, REASON_LABEL } from "../lib/moderation";
import Avatar from "./Avatar";
import Decide from "./Decide";
import { toast } from "./PostCard";
import { ask } from "./Dialogs";
import { FEATURES } from "../lib/features";
import { locale } from "../lib/tr";
import CardTable from "./CardTable";
import { EMAIL_KIND } from "./AdminSecurity";

const KIND_LABEL = { photo: "Photos", carousel: "Carousels", reel: "Shorts", video: "Long videos", text: "Words" };

/** One measure across a few categories: labelled bars, values printed, no legend. */
function BarList({ title, rows }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <figure className="chart barlist">
      <figcaption><b>{title}</b></figcaption>
      {rows.length === 0 && <p className="muted small">Nothing yet.</p>}
      <ul>
        {rows.map((r) => (
          <li key={r.label} title={`${r.label}: ${r.value}`}>
            <span className="bl-label">{r.label}</span>
            <span className="bl-track"><span className="bl-bar" style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }} /></span>
            <span className="bl-value">{count(r.value)}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}


export function OverviewMore({ BarChart }) {
  const [o, setO] = useState(null);
  useEffect(() => {
    api("/admin/overview").then(setO).catch((e) => toast(e.message));
  }, []);
  if (!o) return null;
  return (
    <>
      <div className="tiles">
        <div className="tile"><div className="muted small">Likes today</div><div className="tile-value">{count(o.likes_24h)}</div></div>
        <div className="tile"><div className="muted small">Comments today</div><div className="tile-value">{count(o.comments_24h)}</div></div>
        <div className="tile"><div className="muted small">New follows today</div><div className="tile-value">{count(o.follows_24h)}</div></div>
        <div className="tile"><div className="muted small">Private accounts</div><div className="tile-value">{count(o.private_accounts)}</div></div>
      </div>
      <div className="charts">
        <BarChart title="People active per day" data={o.active_by_day} />
        <BarChart title="Messages per day" data={o.messages_by_day} />
      </div>
      <div className="tiles">
        <div className="tile"><div className="muted small">Direct chats</div><div className="tile-value">{count(o.direct_chats)}</div></div>
        <div className="tile"><div className="muted small">Group chats</div><div className="tile-value">{count(o.group_chats)}</div></div>
        <div className="tile"><div className="muted small">Stories today</div><div className="tile-value">{count(o.stories_24h)}</div></div>
        <div className="tile"><div className="muted small">Stickers made</div><div className="tile-value">{count(o.stickers)}</div></div>
        <div className="tile"><div className="muted small">Database size</div><div className="tile-value small-value">{o.database_size}</div></div>
      </div>
      <div className="charts three">
        <BarList title="Reports by reason, 30 days" rows={o.reports_by_reason.map((r) => ({ label: REASON_LABEL[r.reason] || r.reason, value: r.count }))} />
        <BarList title="Top tags, 30 days" rows={o.top_tags.map((t) => ({ label: `#${t.tag}`, value: t.count }))} />
        <BarList title="Uploaded files" rows={o.media_by_type.map((m) => ({ label: { image: "Photos", video: "Videos", audio: "Audio" }[m.type] || m.type, value: m.count }))} />
      </div>
      <div className="charts">
        <BarList title="Live posts by kind" rows={o.posts_by_kind.map((k) => ({ label: KIND_LABEL[k.kind] || k.kind, value: k.count }))} />
        <BarList
          title="How people sign in"
          rows={[
            { label: "Email", value: o.sign_in.email },
            { label: "Google", value: o.sign_in.google },
            { label: "Phone", value: o.sign_in.phone },
          ]}
        />
      </div>
      <div className="chart top-creators">
        <b>Most loved this month</b>
        {o.top_creators.length === 0 && <p className="muted small">No posts in the last 30 days.</p>}
        <ol>
          {o.top_creators.map((c) => (
            <li key={c.username}>
              <Link to={`/${c.username}`} className="row gap plain">
                <Avatar user={c} size={32} />
                <span className="grow"><b>{c.username}</b><br /><span className="muted tiny">{c.display_name}</span></span>
                <span className="small">{count(c.likes)} likes · {c.posts} posts</span>
              </Link>
            </li>
          ))}
        </ol>
      </div>
      <div className="chart recent-signups">
        <b>Newest accounts</b>
        <ul className="plain-list">
          {o.recent_signups.map((u) => (
            <li key={u.id}>
              <Link to={`/admin?tab=users&user=${encodeURIComponent(u.username)}`} className="row gap plain">
                <Avatar user={u} size={28} />
                <span className="grow"><b>{u.username}</b> <span className="muted small">{u.display_name}</span></span>
                <span className="muted small">{timeAgo(u.created_at)} ago</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
      {o.test_accounts > 0 && (
        <div className="card admin-hint row gap">
          <span className="grow">There are <b>{o.test_accounts}</b> test accounts (emails ending in @test.com) cluttering the site.</span>
          <Link className="btn small" to="/admin?tab=site">Clean up</Link>
        </div>
      )}
    </>
  );
}

const ROLE_ASK = {
  user: (name) => `Take @${name} off the team?`,
  moderator: (name) => `Make @${name} a moderator? They can handle reports, appeals and AI disputes, and warn or suspend people.`,
  admin: (name) => `Make @${name} an admin? They can do everything you can.`,
};

/** A side panel with everything about one person, and the heavy actions. */
export function UserDetail({ id, onClose, onChanged }) {
  const [u, setU] = useState(null);
  const [deciding, setDeciding] = useState(false);
  const { user: me } = useAuth();
  const load = useCallback(() => api(`/admin/users/${id}/detail`).then(setU).catch((e) => toast(e.message)), [id]);
  useEffect(() => { load(); }, [load]);
  const act = async (fn, confirmText, done) => {
    if (confirmText && !(await ask(confirmText, { confirm: "Continue", danger: true }))) return;
    try {
      await fn();
      toast(done);
      onChanged?.();
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()} aria-label="Account details">
        <button className="icon-btn drawer-close" onClick={onClose} aria-label="Close">×</button>
        {!u ? <p className="muted">Loading…</p> : (
          <>
            <div className="row gap">
              <Avatar user={u} size={64} />
              <div className="grow">
                <h2 className="drawer-title">@{u.username}</h2>
                <div className="muted">{u.display_name}</div>
                <div className="row gap tiny">
                  {u.status === "banned" ? <span className="pill bad">Banned</span> : u.suspended_until ? <span className="pill warn">Suspended until {day(u.suspended_until)}</span> : <span className="pill ok">Active</span>}
                  {u.role !== "user" && <span className="pill">{u.role}</span>}
                  {u.is_private && <span className="pill">private</span>}
                </div>
              </div>
            </div>
            {u.bio && <p className="small">{u.bio}</p>}
            <dl className="facts">
              <dt>Email</dt><dd>{u.email || "—"} {u.email && (u.email_verified ? <span className="pill ok">verified</span> : <span className="pill warn">unverified</span>)}</dd>
              <dt>Phone</dt><dd>{u.phone || "—"}</dd>
              <dt>Signs in with</dt><dd>{[u.has_password && "password", u.google_linked && "Google", u.phone && "phone code"].filter(Boolean).join(", ") || "—"}</dd>
              <dt>Birthday</dt><dd>{u.birth_date || "—"}</dd>
              <dt>Country</dt><dd>{countryName(u.country) || "—"}</dd>
              <dt>Joined</dt><dd>{new Date(u.created_at).toLocaleDateString(locale)}</dd>
            </dl>
            <div className="mini-tiles">
              <div><b>{count(u.posts)}</b><span>posts</span></div>
              <div><b>{count(u.comments)}</b><span>comments</span></div>
              <div><b>{count(u.followers)}</b><span>followers</span></div>
              <div><b>{count(u.following)}</b><span>following</span></div>
              <div className={u.open_reports ? "warn" : ""}><b>{u.open_reports}</b><span>open reports</span></div>
            </div>
            <div className="row gap wrap">
              <Link className="btn small" to={`/${u.username}`}>Open profile</Link>
              <button className="btn small" disabled={!u.sessions.length} onClick={() => act(() => api(`/admin/users/${id}/logout`, { method: "POST", body: {} }), `Sign @${u.username} out on every device?`, "Signed out everywhere")}>
                Sign out everywhere
              </button>
              {u.status === "banned" ? (
                <button className="btn small" onClick={() => act(() => api(`/admin/users/${id}`, { method: "PATCH", body: { status: "active" } }), null, "Unbanned")}>Unban</button>
              ) : u.role === "user" && u.id !== me.id && (
                <button className="btn small danger-solid" onClick={() => setDeciding(true)}>Warn, suspend or ban</button>
              )}
              {u.birth_date && (
                <button className="btn small" onClick={() => act(() => api(`/admin/users/${id}/clear-birthday`, { method: "POST" }), `Clear @${u.username}'s birthday and country? The app asks for them again. Only do this if you're sure they made a mistake.`, "Birthday cleared")}>
                  Correct birthday
                </button>
              )}
              {u.suspended_until && <button className="btn small" onClick={() => act(() => api(`/admin/users/${id}/decide`, { method: "POST", body: { action: "lift" } }), null, "Suspension ended")}>End suspension</button>}
              <button className="btn small" onClick={() => act(() => api(`/admin/users/${id}/vouched`, { method: u.vouched ? "DELETE" : "POST" }), null, u.vouched ? "Badge removed" : "Badge granted")}>{u.vouched ? "Remove badge" : "Grant badge"}</button>
              {u.email && !u.email_verified && (
                <button className="btn small" onClick={() => act(() => api(`/admin/users/${id}/verify-email`, { method: "POST" }), `Mark ${u.email} as verified? Only do this if you know they own it.`, "Email marked verified")}>
                  Mark email verified
                </button>
              )}
              {u.email && (
                <button className="btn small" onClick={() => act(async () => {
                  const r = await api(`/admin/users/${id}/password-reset`, { method: "POST" });
                  if (r.dev_link && (await ask("Test mode: no email was sent", { body: `The reset link is ${r.dev_link}`, confirm: "Copy link" }))) {
                    await copyText(r.dev_link);
                  }
                }, `Email @${u.username} a link to choose a new password?`, "Reset email sent")}>
                  Send password reset
                </button>
              )}
              {u.role === "user" && (
                <button className="btn small danger" onClick={() => act(async () => { await api(`/admin/users/${id}/delete`, { method: "POST", body: {} }); onClose(); }, `Delete @${u.username} and everything they posted? This can't be undone.`, "Account deleted")}>
                  Delete account
                </button>
              )}
            </div>

            {u.id !== me.id && (
              <label className="row gap small role-pick">Role
                <select value={u.role} onChange={(e) => act(() => api(`/admin/users/${id}`, { method: "PATCH", body: { role: e.target.value } }), ROLE_ASK[e.target.value](u.username), "Role changed")}>
                  <option value="user">Member</option>
                  <option value="moderator">Moderator</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
            )}
            {deciding && (
              <Decide
                who={`@${u.username}`} canBan onClose={() => setDeciding(false)}
                onDecide={async (body) => {
                  await act(() => api(`/admin/users/${id}/decide`, { method: "POST", body }), null, { warn: "Warned", suspend: "Suspended", ban: "Banned" }[body.action]);
                  setDeciding(false);
                }}
              />
            )}
            {u.decisions.length > 0 && (
              <>
                <h3 className="settings-sub">Decisions about them</h3>
                <ul className="plain-list small">
                  {u.decisions.map((d) => (
                    <li key={d.id}><b>{DECISION[d.kind]}</b>{d.target_type && ` (${d.target_type})`}, {REASON_LABEL[d.reason] || d.reason} · {timeAgo(d.created_at)} ago{d.reversed_at ? " · taken back" : d.appealed_at ? d.outcome ? " · appeal turned down" : " · appeal waiting" : ""}</li>
                  ))}
                </ul>
              </>
            )}

            {u.emails?.length > 0 && (
              <>
                <h3 className="settings-sub">Recent emails</h3>
                <ul className="plain-list small">
                  {u.emails.map((e, i) => <li key={i}>{EMAIL_KIND[e.kind] || e.kind} · {e.status} · {timeAgo(e.created_at)} ago</li>)}
                </ul>
              </>
            )}
            <h3 className="settings-sub">Signed in on</h3>
            {u.sessions.length === 0 && <p className="muted small">Not signed in anywhere.</p>}
            <ul className="plain-list small">
              {u.sessions.map((x) => <li key={x.id}>{x.user_agent.slice(0, 60) || "Unknown device"} · {x.ip} · active {timeAgo(x.last_seen)} ago</li>)}
            </ul>

            <h3 className="settings-sub">Recent posts</h3>
            {u.recent_posts.length === 0 && <p className="muted small">{u.is_private && u.posts > 0 ? "This account is private. Its posts show up here only if they were reported." : "No posts."}</p>}
            <div className="admin-post-grid">
              {u.recent_posts.map((p) => (
                <Link key={p.id} to={`/p/${p.id}`} className={`admin-post-tile ${p.status}`} title={p.title || p.caption}>
                  {p.thumb ? <img src={p.thumb} alt="" /> : <span className="words-tile">{(p.title || p.caption).slice(0, 60)}</span>}
                  {p.status === "removed" && <span className="pill bad">removed</span>}
                </Link>
              ))}
            </div>

            <h3 className="settings-sub">Admin history</h3>
            {u.history.length === 0 && <p className="muted small">No admin actions yet.</p>}
            <ul className="plain-list small">
              {u.history.map((h, i) => <li key={i}><b>{h.action.replaceAll("_", " ")}</b> by @{h.admin || "deleted"} · {timeAgo(h.created_at)} ago{h.note && ` · ${h.note}`}</li>)}
            </ul>
          </>
        )}
      </aside>
    </div>
  );
}

/** The posts on the site, to search and moderate. */
export function Content() {
  const [f, setF] = useState({ q: "", kind: "", status: "", reported: false });
  const [list, setList] = useState(null);
  const load = useCallback(() => {
    const qs = new URLSearchParams({ q: f.q, kind: f.kind, status: f.status, reported: f.reported });
    return api(`/admin/posts?${qs}`).then(setList).catch((e) => toast(e.message));
  }, [f]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);
  const act = async (p, action) => {
    try {
      if (action === "remove") {
        if (!(await ask("Take this post down?", { body: "It will be hidden from everyone. You can restore it later from Content.", confirm: "Remove", danger: true }))) return;
        await api(`/admin/posts/${p.id}/remove`, { method: "POST", body: { note: "" } });
      } else {
        await api(`/admin/posts/${p.id}/restore`, { method: "POST" });
      }
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <>
      <div className="row gap wrap admin-filters">
        <input className="grow" placeholder="Search words, titles or @author" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value.replace(/^@/, "") })} style={{ maxWidth: 360 }} />
        <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} aria-label="Kind">
          <option value="">Every kind</option>
          {Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} aria-label="Status">
          <option value="">Live and removed</option>
          <option value="active">Live</option>
          <option value="removed">Removed</option>
        </select>
        <label className="row gap small"><input type="checkbox" checked={f.reported} onChange={(e) => setF({ ...f, reported: e.target.checked })} /> Reported only</label>
      </div>
      <p className="muted small">What a private account posted, or someone deleted, shows up here only if it was reported.</p>
      <CardTable label="Posts" columns={["Post", "Author", "Kind", "Likes", "Comments", "Reports", "Posted", ""]} empty={list?.length === 0 && "No posts match."}>
        {list?.map((p) => (
          <tr key={p.id} className={p.status === "removed" ? "dim" : ""}>
            <td>
              <Link to={`/p/${p.id}`} className="row gap plain admin-post-cell">
                {p.thumb ? <img src={p.thumb} alt="" /> : <span className="words-chip">Aa</span>}
                <span className="clamp2">{p.title ? <b>{p.title} </b> : null}{p.caption || <i className="muted">No caption</i>}</span>
              </Link>
            </td>
            <td><Link to={`/${p.author}`}>@{p.author}</Link></td>
            <td className="small">{KIND_LABEL[p.kind] || p.kind}</td>
            <td>{count(p.like_count)}</td>
            <td>{count(p.comment_count)}</td>
            <td>{p.open_reports ? <span className="pill bad">{p.open_reports}</span> : "—"}</td>
            <td className="small nowrap">{timeAgo(p.created_at)} ago</td>
            <td className="nowrap">
              {p.status === "removed" ? (
                <button className="btn small" onClick={() => act(p, "restore")}>Restore</button>
              ) : (
                <button className="btn small danger-solid" onClick={() => act(p, "remove")}>Remove</button>
              )}
            </td>
          </tr>
        ))}
      </CardTable>
    </>
  );
}

/** The daily prompt for the next two weeks: write your own or keep the built-in one. */
function PromptPlanner() {
  const [days, setDays] = useState(null);
  const [drafts, setDrafts] = useState({});
  useEffect(() => {
    api("/admin/prompts").then(setDays).catch((e) => toast(e.message));
  }, []);
  const save = async (day, text) => {
    try {
      const r = text === null ? await api(`/admin/prompts/${day}`, { method: "DELETE" }) : await api(`/admin/prompts/${day}`, { method: "PUT", body: { text } });
      setDays(days.map((d) => (d.day === day ? r : d)));
      setDrafts({ ...drafts, [day]: undefined });
      toast(text === null ? "Back to the built-in prompt" : "Prompt saved");
      window.dispatchEvent(new Event("prompt-changed"));
    } catch (e) {
      toast(e.message);
    }
  };
  if (!days) return null;
  return (
    <section className="card stack prompt-planner">
      <div>
        <b>Daily prompt</b>
        <p className="muted small">One question for everyone each day (UTC). People answer with a live camera shot or words typed by hand, and see others' answers after they answer. Days you leave alone use the built-in list.</p>
      </div>
      {days.map((d) => {
        const draft = drafts[d.day];
        return (
          <div key={d.day} className="planner-row">
            <span className="planner-day">{new Date(`${d.day}T12:00:00Z`).toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" })}</span>
            <input value={draft ?? d.text} maxLength={140} onChange={(e) => setDrafts({ ...drafts, [d.day]: e.target.value })} aria-label={`Prompt for ${d.day}`} />
            {draft !== undefined && draft !== d.text ? (
              <button className="btn small primary" disabled={!draft.trim()} onClick={() => save(d.day, draft)}>Save</button>
            ) : d.custom ? (
              <button className="btn small" onClick={() => save(d.day, null)}>Reset</button>
            ) : (
              <span className="muted tiny planner-tag">built-in</span>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** Site-wide switches: the banner, sign-ups, and test-data cleanup. */
export function Site() {
  const [s, setS] = useState(null);
  const [text, setText] = useState("");
  const [clean, setClean] = useState(null);
  const load = () => {
    api("/admin/site").then((r) => { setS(r); setText(r.announcement); }).catch((e) => toast(e.message));
    api("/admin/cleanup").then(setClean).catch(() => {});
  };
  useEffect(load, []);
  const save = async (body, done) => {
    try {
      const r = await api("/admin/site", { method: "PATCH", body });
      setS(r);
      setText(r.announcement);
      window.dispatchEvent(new Event("site-changed"));
      toast(done);
    } catch (e) {
      toast(e.message);
    }
  };
  const cleanup = async () => {
    if (!(await ask(`Delete ${clean.count} test accounts and everything they posted? Admin accounts are kept.`, { body: "This can't be undone.", confirm: "Delete accounts", danger: true }))) return;
    try {
      const r = await api("/admin/cleanup", { method: "POST" });
      toast(`Deleted ${r.deleted} test accounts`);
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!s) return <p className="muted">Loading…</p>;
  return (
    <div className="site-settings">
      {FEATURES.dailyPrompt && <PromptPlanner />}
      <section className="card stack">
        <div>
          <b>Announcement banner</b>
          <p className="muted small">Shown at the top of every page for everyone, until they dismiss it.</p>
        </div>
        <textarea rows={2} maxLength={280} placeholder="e.g. Human will be down for maintenance tonight at 11 PM." value={text} onChange={(e) => setText(e.target.value)} />
        {text && <div className="announce-bar preview">{text}</div>}
        <div className="row gap">
          <button className="btn primary" disabled={text === s.announcement} onClick={() => save({ announcement: text }, text ? "Banner is live" : "Banner removed")}>{text ? "Publish banner" : "Remove banner"}</button>
          {s.announcement && <button className="btn" onClick={() => save({ announcement: "" }, "Banner removed")}>Take it down</button>}
          <span className="muted tiny">{text.length}/280</span>
        </div>
      </section>
      <section className="card setting-row">
        <div className="grow">
          <b>Open sign-ups</b>
          <div className="muted small">Turn off to stop new accounts. People on the admin email list can still join.</div>
        </div>
        <label className="switch">
          <input type="checkbox" aria-label="Open sign-ups" checked={s.signups_open} onChange={(e) => save({ signups_open: e.target.checked }, e.target.checked ? "Sign-ups are open" : "Sign-ups are closed")} />
          <span />
        </label>
      </section>
      <SampleContent onChanged={load} />
      <AutoFollow current={s.auto_follow} onSave={(v) => save({ auto_follow: v }, v ? `New accounts now follow @${v}` : "Auto-follow is off")} />
      <section className="card stack danger-zone">
        <b>Remove test accounts</b>
        <p className="muted small">The automated tests make accounts with emails ending in @test.com. This deletes them and everything they posted. Admin accounts are kept.</p>
        {clean && (
          <>
            <p className="small">{clean.count ? <>Found <b>{clean.count}</b>: {clean.sample.map((n) => `@${n}`).join(", ")}{clean.count > clean.sample.length ? "…" : ""}</> : "No test accounts right now."}</p>
            <div><button className="btn danger" disabled={!clean.count} onClick={cleanup}>Delete {clean.count || ""} test accounts</button></div>
          </>
        )}
      </section>
    </div>
  );
}

/** Adds a batch of sample photo posts, long videos, shorts and words posts for trying the app. */
function SampleContent({ onChanged }) {
  const [st, setSt] = useState(null);
  const load = useCallback(() => api("/admin/samples").then(setSt).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const running = st?.progress?.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [running, load]);
  const [wasRunning, setWasRunning] = useState(false);
  useEffect(() => {
    if (running) setWasRunning(true);
    else if (wasRunning) {
      setWasRunning(false);
      onChanged?.();
      toast(st?.progress?.failed ? `Sample content added, ${st.progress.failed} failed` : "Sample content added");
    }
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = async () => {
    try {
      setSt({ ...st, ...(await api("/admin/samples", { method: "POST" })) });
    } catch (e) {
      toast(e.message);
    }
  };
  const p = st?.progress;
  return (
    <section className="card stack">
      <div>
        <b>Sample content</b>
        <p className="muted small">
          Adds 8 sample accounts (you follow them) and a batch of 48 posts: 20 photo posts, 8 long videos, 12 shorts and 8 words posts,
          with likes and comments. Each tap adds another batch. Videos take a few minutes to make. Remove them all with "Delete test accounts" below.
        </p>
      </div>
      {st && <p className="small">{st.posts ? <>Right now: <b>{st.posts}</b> sample posts from {st.accounts} accounts.</> : "No sample content yet."}</p>}
      {running && (
        <div className="stack">
          <div className="sample-progress"><span style={{ width: `${p.total ? (100 * (p.done + p.failed)) / p.total : 3}%` }} /></div>
          <p className="muted small">Making post {Math.min(p.done + p.failed + 1, p.total || 1)} of {p.total || "…"}. You can leave this page; it keeps going.</p>
        </div>
      )}
      {!running && p?.error && <p className="error small">Last run: {p.error}</p>}
      <div><button className="btn primary" disabled={!st || running} onClick={start}>{running ? "Adding…" : "Add sample content"}</button></div>
    </section>
  );
}

function AutoFollow({ current, onSave }) {
  const [v, setV] = useState(current || "");
  const [busy, setBusy] = useState(false);
  const apply = async () => {
    if (!(await ask(`Make every account follow @${current}?`, { body: "People who unfollowed will follow again. New accounts already follow automatically.", confirm: "Apply to everyone" }))) return;
    setBusy(true);
    try {
      const r = await api("/admin/auto-follow/apply", { method: "POST" });
      toast(`${r.added} new follows added`);
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card stack">
      <div>
        <b>Everyone follows</b>
        <p className="muted small">Every new account starts by following this account. Leave it empty to turn this off.</p>
      </div>
      <div className="row gap">
        <div className="at-input grow"><span>@</span><input value={v} placeholder="username" onChange={(e) => setV(e.target.value.replace(/^@/, "").toLowerCase())} /></div>
        <button className="btn primary" disabled={v === (current || "")} onClick={() => onSave(v)}>Save</button>
      </div>
      {current && <div><button className="btn small" disabled={busy} onClick={apply}>Apply to every existing account now</button></div>}
    </section>
  );
}
