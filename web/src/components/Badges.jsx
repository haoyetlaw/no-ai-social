import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { count, timeAgo } from "../lib/format";
import Avatar from "./Avatar";
import HumanBadge, { BADGES, BadgeMark, badgesOf } from "./HumanBadge";
import { toast } from "./PostCard";
import { ask } from "./Dialogs";

/** A profile's badges spelled out under the name. Vouched has its own line, so it's left out. */
export function ProfileBadges({ user, isMe = false }) {
  const list = badgesOf(user).filter((b) => b !== "vouched");
  const canApply = isMe && !list.includes("creator") && !list.includes("brand");
  if (!list.length && !canApply) return null;
  return (
    <div className="badge-pills">
      {list.map((b) => <BadgeMark key={b} badge={b} pill size={13} />)}
      {canApply && <Link className="btn link tiny" to="/settings?s=badges">Get verified</Link>}
    </div>
  );
}

/** One click to the Human badge, shown on your own profile until you have it. */
export function VerifyHumanCard({ onDone }) {
  return (
    <div className="verify-human">
      <BadgeMark badge="human" size={26} />
      <div className="grow">
        <div className="strong">Get your Human badge</div>
        <div className="muted small">Confirm you're a person and a Human badge shows next to your name.</div>
      </div>
      <VerifyHumanButton onDone={onDone} />
    </div>
  );
}

const EMPTY = { kind: "creator", legal_name: "", category: "", links: ["", ""], note: "" };

function ApplyForm({ onSent }) {
  const [f, setF] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const brand = f.kind === "brand";
  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("/badges/requests", { method: "POST", body: { ...f, links: f.links.filter((l) => l.trim()) } });
      toast("Request sent. We'll review it by hand");
      onSent();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="badge-form" onSubmit={send}>
      <div className="badge-kind" role="radiogroup" aria-label="Badge">
        {["creator", "brand"].map((k) => (
          <button type="button" key={k} role="radio" aria-checked={f.kind === k} className={f.kind === k ? "btn primary small" : "btn small"} onClick={() => set("kind", k)}>
            {BADGES[k].label}
          </button>
        ))}
      </div>
      <p className="muted small">
        {brand
          ? "For the official account of a company, brand or organization."
          : "For creators, artists, athletes, journalists and other public figures who are likely to be impersonated."}
      </p>
      <label>
        {brand ? "Company or organization name" : "Your real name"}
        <input required maxLength={100} value={f.legal_name} onChange={(e) => set("legal_name", e.target.value)} placeholder={brand ? "Acme Coffee Ltd" : "Jane Doe"} />
      </label>
      <label>
        Category
        <input maxLength={60} value={f.category} onChange={(e) => set("category", e.target.value)} placeholder={brand ? "Coffee roaster" : "Musician, YouTuber, athlete…"} />
      </label>
      <label>
        Links where we can check it's {brand ? "the company" : "you"}
        {f.links.map((l, i) => (
          <input
            key={i}
            value={l}
            maxLength={300}
            placeholder={i === 0 ? (brand ? "Official website" : "Another profile or your website") : "Press coverage, Wikipedia, another profile…"}
            onChange={(e) => set("links", f.links.map((x, j) => (j === i ? e.target.value : x)))}
          />
        ))}
        {f.links.length < 5 && <button type="button" className="btn link tiny" onClick={() => set("links", [...f.links, ""])}>Add another link</button>}
      </label>
      <label>
        Anything else (optional)
        <textarea rows={3} maxLength={1000} value={f.note} onChange={(e) => set("note", e.target.value)} placeholder={brand ? "e.g. Email us from the company domain at hello@acme.example to confirm" : "e.g. Post a code on your other profile and we'll check it"} />
      </label>
      <div><button className="btn primary" disabled={busy || !f.legal_name.trim() || !f.links.some((l) => l.trim())}>Send for review</button></div>
    </form>
  );
}

/** Settings > Badges: what you have, the Human button, and creator or brand requests. */
export function BadgeSettings() {
  const [d, setD] = useState(null);
  const load = useCallback(() => api("/badges/me").then(setD).catch((e) => toast(e.message)), []);
  useEffect(() => {
    load();
  }, [load]);
  const withdraw = async () => {
    if (!(await ask("Withdraw your request?", { confirm: "Withdraw" }))) return;
    try {
      await api("/badges/requests/mine", { method: "DELETE" });
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!d) return <p className="muted">Loading…</p>;
  const req = d.request;
  const pending = req?.status === "pending";
  return (
    <div className="stack">
      <header className="settings-head">
        <h2>Badges</h2>
        <p className="muted">Badges show next to your name across Human.</p>
      </header>
      <div className="badge-cards">
        <div className="badge-card">
          <span className="badge-icon"><BadgeMark badge={d.badges.includes("vouched") ? "vouched" : "human"} size={24} /></span>
          <div className="grow">
            <b>Human</b>
            <div className="muted small">Confirm you're a person. When 3 vouched members who know you vouch for you, it becomes a Vouched human badge.</div>
            {d.human ? <div className="small">✓ {d.badges.includes("vouched") ? "You're a vouched human" : "You're verified as human"}</div> : <VerifyHumanButton onDone={load} />}
          </div>
        </div>
        <div className="badge-card">
          <span className="badge-icon"><BadgeMark badge={d.verified_kind || "creator"} size={24} /></span>
          <div className="grow">
            <b>Verified creator or brand</b>
            <div className="muted small">
              For public figures and companies people might impersonate. A person on our team checks each request by hand, which can take a few days.
            </div>
            {d.verified_kind && <div className="small">✓ You have the {BADGES[d.verified_kind].label} badge</div>}
            {pending && (
              <div className="small">
                Your {BADGES[req.kind].label} request for <b>{req.legal_name}</b> is waiting for review (sent {timeAgo(req.created_at)} ago).{" "}
                <button className="btn link tiny" onClick={withdraw}>Withdraw</button>
              </div>
            )}
            {req?.status === "rejected" && (
              <div className="small">
                Your {BADGES[req.kind].label} request wasn't approved{req.admin_note ? `: ${req.admin_note}` : "."} You can apply again with more links.
              </div>
            )}
            {!pending && !d.verified_kind && <ApplyForm onSent={load} />}
          </div>
        </div>
        {d.badges.includes("beta") && (
          <div className="badge-card">
            <span className="badge-icon"><BadgeMark badge="beta" size={22} /></span>
            <div className="grow">
              <b>Beta</b>
              <div className="muted small">You joined during the beta. Thanks for helping shape Human.</div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function VerifyHumanButton({ onDone }) {
  const [busy, setBusy] = useState(false);
  return (
    <div>
      <button
        className="btn primary small"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api("/badges/human", { method: "POST" });
            toast("You're verified as human");
            onDone?.();
          } catch (e) {
            toast(e.message);
            setBusy(false);
          }
        }}
      >
        Verify I'm human
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- admin

const HOLDER_TABS = ["creator", "brand", "vouched", "human", "beta"];

/** Admin > Badges: the review queue, the beta switch, and who has each badge. */
export function AdminBadges({ onChanged }) {
  const [sum, setSum] = useState(null);
  const loadSum = useCallback(() => api("/admin/badges").then(setSum).catch((e) => toast(e.message)), []);
  useEffect(() => {
    loadSum();
  }, [loadSum]);
  const changed = () => {
    loadSum();
    onChanged?.();
  };
  const setBeta = async (on) => {
    if (!on && !(await ask("Turn off Beta badges?", { body: "Every Beta badge is hidden and new accounts stop getting one. Turn it back on to show them again.", confirm: "Turn off" }))) return;
    try {
      await api("/admin/badges/beta", { method: "POST", body: { enabled: on } });
      toast(on ? "Beta badges are on" : "Beta badges are off");
      changed();
    } catch (e) {
      toast(e.message);
    }
  };
  const betaEveryone = async () => {
    if (!(await ask(`Give the Beta badge to ${sum.without_beta} accounts that don't have it?`, { confirm: "Give Beta badge" }))) return;
    try {
      const r = await api("/admin/badges/beta/everyone", { method: "POST" });
      toast(`Added the Beta badge to ${r.added} accounts`);
      changed();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!sum) return <p className="muted">Loading…</p>;
  return (
    <div>
      <div className="badge-tiles">
        {HOLDER_TABS.map((b) => (
          <div className="tile" key={b}>
            <div className="muted small badge-tile-label"><BadgeMark badge={b} size={13} /> {BADGES[b].label}</div>
            <div className="tile-value">{count(sum[b])}</div>
          </div>
        ))}
      </div>
      <section className="beta-switch">
        <div className="grow">
          <b>Beta badge</b>
          <div className="muted small">
            While on, every new account gets the Beta badge and Beta badges show. Off hides them all and stops new ones; nothing is deleted.
          </div>
        </div>
        {sum.without_beta > 0 && sum.beta_on && <button className="btn small" onClick={betaEveryone}>Give to {count(sum.without_beta)} accounts without it</button>}
        <label className="switch" aria-label="Beta badge">
          <input type="checkbox" checked={sum.beta_on} onChange={(e) => setBeta(e.target.checked)} />
          <span />
        </label>
      </section>
      <Requests pending={sum.pending} onChanged={changed} />
      <Holders onChanged={changed} />
    </div>
  );
}

function Requests({ pending, onChanged }) {
  const [status, setStatus] = useState("pending");
  const [list, setList] = useState(null);
  const load = useCallback(() => api(`/admin/badges/requests?status=${status}`).then(setList).catch((e) => toast(e.message)), [status]);
  useEffect(() => {
    load();
  }, [load]);
  const [declining, setDeclining] = useState(null);
  const [reason, setReason] = useState("");
  const decide = async (r, approve, note = "") => {
    if (approve && !(await ask(`Give @${r.user.username} the ${BADGES[r.request.kind].label} badge?`, { body: r.current_kind && r.current_kind !== r.request.kind ? `This replaces their ${BADGES[r.current_kind].label} badge.` : undefined, confirm: "Approve" }))) {
      return;
    }
    try {
      await api(`/admin/badges/requests/${r.request.id}/review`, { method: "POST", body: { approve, note } });
      toast(approve ? `@${r.user.username} is now a ${BADGES[r.request.kind].label}` : "Request declined");
      setDeclining(null);
      load();
      onChanged();
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <section className="stack" style={{ marginBottom: 24 }}>
      <div className="row gap">
        <h3 className="grow">Verification requests {pending > 0 && <span className="tab-badge">{pending}</span>}</h3>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Show">
          <option value="pending">Waiting for review</option>
          <option value="approved">Approved</option>
          <option value="rejected">Declined</option>
          <option value="all">All</option>
        </select>
      </div>
      {list?.length === 0 && <p className="muted">{status === "pending" ? "No requests waiting. All caught up." : "Nothing here."}</p>}
      {list?.map((r) => (
        <div className="badge-request" key={r.request.id}>
          <div className="row gap">
            <Link to={`/${r.user.username}`} className="row gap plain grow">
              <Avatar user={r.user} size={36} />
              <span>
                <b>@{r.user.username}</b><HumanBadge user={r.user} size={13} />
                <br />
                <span className="muted tiny">
                  {count(r.followers)} followers · {count(r.posts)} posts · joined {timeAgo(r.joined)} ago
                  {r.email ? ` · ${r.email}${r.email_verified ? "" : " (unverified)"}` : ""}
                </span>
              </span>
            </Link>
            <span className={`badge-pill badge-${r.request.kind}`}><BadgeMark badge={r.request.kind} size={13} />{BADGES[r.request.kind].label}</span>
          </div>
          <div className="small">
            <b>{r.request.legal_name}</b>{r.request.category && <span className="muted"> · {r.request.category}</span>}
          </div>
          <ul className="links small">
            {r.request.links.map((l) => <li key={l}><a href={l} target="_blank" rel="noopener noreferrer nofollow">{l}</a></li>)}
          </ul>
          {r.request.note && <p className="small" style={{ whiteSpace: "pre-wrap" }}>{r.request.note}</p>}
          <div className="row gap">
            <span className="muted tiny grow">
              Sent {timeAgo(r.request.created_at)} ago
              {r.request.status !== "pending" && <> · {r.request.status === "approved" ? "approved" : "declined"} by @{r.reviewer || "?"}{r.request.admin_note ? `: ${r.request.admin_note}` : ""}</>}
            </span>
            {r.request.status === "pending" && declining !== r.request.id && (
              <>
                <button className="btn small" onClick={() => { setDeclining(r.request.id); setReason("We couldn't confirm it's you from these links."); }}>Decline</button>
                <button className="btn small primary" onClick={() => decide(r, true)}>Approve</button>
              </>
            )}
          </div>
          {declining === r.request.id && (
            <div className="stack">
              <label className="small">
                Reason, shown to the applicant (optional)
                <textarea rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <div className="row gap">
                <button className="btn small" onClick={() => setDeclining(null)}>Cancel</button>
                <button className="btn small danger-solid" onClick={() => decide(r, false, reason)}>Decline request</button>
              </div>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function Holders({ onChanged }) {
  const [badge, setBadge] = useState("creator");
  const [q, setQ] = useState("");
  const [list, setList] = useState(null);
  const [grantName, setGrantName] = useState("");
  const load = useCallback(
    () => api(`/admin/badges/holders?badge=${badge}&q=${encodeURIComponent(q)}`).then(setList).catch((e) => toast(e.message)),
    [badge, q]
  );
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);
  const path = (id) => (badge === "vouched" ? `/admin/users/${id}/vouched` : `/admin/users/${id}/badges/${badge}`);
  const remove = async (u) => {
    if (!(await ask(`Remove the ${BADGES[badge].label} badge from @${u.username}?`, { confirm: "Remove", danger: true }))) return;
    try {
      await api(path(u.id), { method: "DELETE" });
      load();
      onChanged();
    } catch (e) {
      toast(e.message);
    }
  };
  const grant = async (e) => {
    e.preventDefault();
    const name = grantName.trim().replace(/^@/, "");
    if (!name) return;
    try {
      const u = await api(`/users/${encodeURIComponent(name)}`);
      await api(path(u.id), { method: "POST" });
      toast(`@${u.username} has the ${BADGES[badge].label} badge`);
      setGrantName("");
      load();
      onChanged();
    } catch (err) {
      toast(err.status === 404 ? `There's no account called @${name}` : err.message);
    }
  };
  return (
    <section className="stack">
      <h3>Who has each badge</h3>
      <div className="tabs left" role="tablist">
        {HOLDER_TABS.map((b) => (
          <button key={b} role="tab" aria-selected={badge === b} className={badge === b ? "tab active" : "tab"} onClick={() => setBadge(b)}>
            {BADGES[b].label}
          </button>
        ))}
      </div>
      <div className="holder-tools">
        <input placeholder="Search username or name" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search badge holders" />
        <form onSubmit={grant}>
          <input placeholder="@username" value={grantName} onChange={(e) => setGrantName(e.target.value)} aria-label="Give the badge to" />
          <button className="btn small primary" disabled={!grantName.trim()}>Give {BADGES[badge].label}</button>
        </form>
      </div>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Table, scrolls sideways">
        <table className="data-table full">
          <thead>
            <tr><th>User</th><th>Since</th><th><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {list?.map((h) => (
              <tr key={h.user.id}>
                <td><Link to={`/${h.user.username}`} className="row gap plain"><Avatar user={h.user} size={28} /> <span><b>{h.user.username}</b><HumanBadge user={h.user} size={13} /><br /><span className="muted tiny">{h.user.display_name}</span></span></Link></td>
                <td className="small">{h.since ? new Date(h.since).toLocaleDateString() : "—"}</td>
                <td className="nowrap"><button className="btn small" onClick={() => remove(h.user)}>Remove badge</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {list?.length === 0 && <p className="muted center">Nobody has this badge{q ? " matching that search" : ""}.</p>}
      </div>
    </section>
  );
}
