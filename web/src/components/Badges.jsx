import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { count, timeAgo } from "../lib/format";
import { locale, tr } from "../lib/tr";
import Avatar from "./Avatar";
import HumanBadge, { BADGES, BadgeMark, badgesOf } from "./HumanBadge";
import { toast } from "./PostCard";
import { ask } from "./Dialogs";
import CardTable from "./CardTable";

/** A profile's badges spelled out under the name. Vouched has its own line, so it's left out. */
export function ProfileBadges({ user, isMe = false }) {
  const list = badgesOf(user).filter((b) => b !== "vouched");
  const canVerify = isMe && !user.vouched && !list.includes("human");
  if (!list.length && !canVerify) return null;
  return (
    <div className="badge-pills">
      {list.map((b) => <BadgeMark key={b} badge={b} pill size={13} />)}
      {canVerify && <Link className="btn link tiny" to="/settings?s=badges">{tr("Say you're human")}</Link>}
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
      toast(tr("Request sent. We'll review it by hand"));
      onSent();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="badge-form" onSubmit={send}>
      <div className="badge-kind" role="radiogroup" aria-label={tr("Badge")}>
        {["creator", "brand"].map((k) => (
          <button type="button" key={k} role="radio" aria-checked={f.kind === k} className={f.kind === k ? "btn primary small" : "btn small"} onClick={() => set("kind", k)}>
            {BADGES[k].label}
          </button>
        ))}
      </div>
      <p className="muted small">
        {brand
          ? tr("For the official account of a company, brand or organization.")
          : tr("For creators, artists, athletes, journalists and other public figures who are likely to be impersonated.")}
      </p>
      <label>
        {brand ? tr("Company or organization name") : tr("Your real name")}
        <input required maxLength={100} value={f.legal_name} onChange={(e) => set("legal_name", e.target.value)} placeholder={brand ? tr("Acme Coffee Ltd") : tr("Jane Doe")} />
      </label>
      <label>
        {tr("Category")}
        <input maxLength={60} value={f.category} onChange={(e) => set("category", e.target.value)} placeholder={brand ? tr("Coffee roaster") : tr("Musician, YouTuber, athlete…")} />
      </label>
      <label>
        {brand ? tr("Links where we can check it's the company") : tr("Links where we can check it's you")}
        {f.links.map((l, i) => (
          <input
            key={i}
            value={l}
            maxLength={300}
            placeholder={i === 0 ? (brand ? tr("Official website") : tr("Another profile or your website")) : tr("Press coverage, Wikipedia, another profile…")}
            onChange={(e) => set("links", f.links.map((x, j) => (j === i ? e.target.value : x)))}
          />
        ))}
        {f.links.length < 5 && <button type="button" className="btn link tiny" onClick={() => set("links", [...f.links, ""])}>{tr("Add another link")}</button>}
      </label>
      <label>
        {tr("Anything else (optional)")}
        <textarea rows={3} maxLength={1000} value={f.note} onChange={(e) => set("note", e.target.value)} placeholder={brand ? tr("e.g. Email us from the company domain at hello@acme.example to confirm") : tr("e.g. Post a code on your other profile and we'll check it")} />
      </label>
      <div><button className="btn primary" disabled={busy || !f.legal_name.trim() || !f.links.some((l) => l.trim())}>{tr("Send for review")}</button></div>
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
    if (!(await ask(tr("Withdraw your request?"), { confirm: tr("Withdraw") }))) return;
    try {
      await api("/badges/requests/mine", { method: "DELETE" });
      load();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!d) return <p className="muted">{tr("Loading…")}</p>;
  const req = d.request;
  const pending = req?.status === "pending";
  return (
    <div className="stack">
      <header className="settings-head">
        <h2>{tr("Badges")}</h2>
        <p className="muted">{tr("Badges that others stand behind show next to your name. The rest are on your profile.")}</p>
      </header>
      <div className="badge-cards">
        <div className="badge-card">
          <span className="badge-icon"><BadgeMark badge={d.badges.includes("vouched") ? "vouched" : "human"} size={24} /></span>
          <div className="grow">
            <b>{tr("Human|badge")}</b>
            <div className="muted small">{tr("Your own word, so it only shows on your profile. When 3 vouched members who know you vouch for you, you get the Vouched human badge instead, and that one shows next to your name.")}</div>
            {d.human ? <div className="small">✓ {d.badges.includes("vouched") ? tr("You're a vouched human") : tr("Your profile says you're human")}</div> : <VerifyHumanButton onDone={load} />}
          </div>
        </div>
        <div className="badge-card">
          <span className="badge-icon"><BadgeMark badge={d.verified_kind || "creator"} size={24} /></span>
          <div className="grow">
            <b>{tr("Verified creator or brand")}</b>
            <div className="muted small">
              {tr("For public figures and companies people might impersonate. A person on our team checks each request by hand, which can take a few days.")}
            </div>
            {d.verified_kind && <div className="small">{tr("✓ You have the {label} badge", { label: BADGES[d.verified_kind].label })}</div>}
            {pending && (
              <div className="small">
                {tr("Your {label} request for <a>{legal_name}</a> is waiting for review (sent {when} ago).", { label: BADGES[req.kind].label, legal_name: req.legal_name, a: (c) => <b>{c}</b>, when: timeAgo(req.created_at) })}{" "}
                <button className="btn link tiny" onClick={withdraw}>{tr("Withdraw")}</button>
              </div>
            )}
            {req?.status === "rejected" && (
              <div className="small">
                {tr("Your {label} request wasn't approved", { label: BADGES[req.kind].label })}{req.admin_note ? `: ${req.admin_note}` : "."} {tr("You can apply again with more links.")}
              </div>
            )}
            {!pending && !d.verified_kind && <ApplyForm onSent={load} />}
          </div>
        </div>
        {d.badges.includes("beta") && (
          <div className="badge-card">
            <span className="badge-icon"><BadgeMark badge="beta" size={22} /></span>
            <div className="grow">
              <b>{tr("Beta")}</b>
              <div className="muted small">{tr("You joined during the beta. Thanks for helping shape Human.")}</div>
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
            toast(tr("Your profile says you're human"));
            onDone?.();
          } catch (e) {
            toast(e.message);
            setBusy(false);
          }
        }}
      >
        {tr("I'm human")}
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
    if (!on && !(await ask(tr("Turn off Beta badges?"), { body: tr("Every Beta badge is hidden and new accounts stop getting one. Turn it back on to show them again."), confirm: tr("Turn off") }))) return;
    try {
      await api("/admin/badges/beta", { method: "POST", body: { enabled: on } });
      toast(on ? tr("Beta badges are on") : tr("Beta badges are off"));
      changed();
    } catch (e) {
      toast(e.message);
    }
  };
  const betaEveryone = async () => {
    if (!(await ask(tr("Give the Beta badge to {without_beta} accounts that don't have it?", { without_beta: sum.without_beta }), { confirm: tr("Give Beta badge") }))) return;
    try {
      const r = await api("/admin/badges/beta/everyone", { method: "POST" });
      toast(tr("Added the Beta badge to {added} accounts", { added: r.added }));
      changed();
    } catch (e) {
      toast(e.message);
    }
  };
  if (!sum) return <p className="muted">{tr("Loading…")}</p>;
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
          <b>{tr("Beta badge")}</b>
          <div className="muted small">
            {tr("While on, every new account gets the Beta badge and Beta badges show. Off hides them all and stops new ones; nothing is deleted.")}
          </div>
        </div>
        {sum.without_beta > 0 && sum.beta_on && <button className="btn small" onClick={betaEveryone}>{tr("Give to {without_beta} accounts without it", { without_beta: count(sum.without_beta) })}</button>}
        <label className="switch" aria-label={tr("Beta badge")}>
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
    if (approve && !(await ask(tr("Give @{name} the {label} badge?", { name: r.user.username, label: BADGES[r.request.kind].label }), { body: r.current_kind && r.current_kind !== r.request.kind ? tr("This replaces their {label} badge.", { label: BADGES[r.current_kind].label }) : undefined, confirm: tr("Approve") }))) {
      return;
    }
    try {
      await api(`/admin/badges/requests/${r.request.id}/review`, { method: "POST", body: { approve, note } });
      toast(approve ? tr("@{name} is now a {label}", { name: r.user.username, label: BADGES[r.request.kind].label }) : tr("Request declined"));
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
        <h3 className="grow">{tr("Verification requests")} {pending > 0 && <span className="tab-badge">{pending}</span>}</h3>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={tr("Show")}>
          <option value="pending">{tr("Waiting for review")}</option>
          <option value="approved">{tr("Approved")}</option>
          <option value="rejected">{tr("Declined")}</option>
          <option value="all">{tr("All")}</option>
        </select>
      </div>
      {list?.length === 0 && <p className="muted">{status === "pending" ? tr("No requests waiting. All caught up.") : tr("Nothing here.")}</p>}
      {list?.map((r) => (
        <div className="badge-request" key={r.request.id}>
          <div className="row gap">
            <Link to={`/${r.user.username}`} className="row gap plain grow">
              <Avatar user={r.user} size={36} />
              <span>
                <b>@{r.user.username}</b><HumanBadge user={r.user} size={13} />
                <br />
                <span className="muted tiny">
                  {tr("{followers} followers · {posts} posts · joined {joined} ago", { followers: count(r.followers), posts: count(r.posts), joined: timeAgo(r.joined) })}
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
              {tr("Sent {when} ago", { when: timeAgo(r.request.created_at) })}
              {r.request.status !== "pending" && <> · {r.request.status === "approved" ? tr("approved by @{name}", { name: r.reviewer || "?" }) : tr("declined by @{name}", { name: r.reviewer || "?" })}{r.request.admin_note ? `: ${r.request.admin_note}` : ""}</>}
            </span>
            {r.request.status === "pending" && declining !== r.request.id && (
              <>
                <button className="btn small" onClick={() => { setDeclining(r.request.id); setReason(tr("We couldn't confirm it's you from these links.")); }}>{tr("Decline")}</button>
                <button className="btn small primary" onClick={() => decide(r, true)}>{tr("Approve")}</button>
              </>
            )}
          </div>
          {declining === r.request.id && (
            <div className="stack">
              <label className="small">
                {tr("Reason, shown to the applicant (optional)")}
                <textarea rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <div className="row gap">
                <button className="btn small" onClick={() => setDeclining(null)}>{tr("Cancel")}</button>
                <button className="btn small danger-solid" onClick={() => decide(r, false, reason)}>{tr("Decline request")}</button>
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
    if (!(await ask(tr("Remove the {label} badge from @{name}?", { label: BADGES[badge].label, name: u.username }), { confirm: tr("Remove"), danger: true }))) return;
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
      toast(tr("@{name} has the {label} badge", { name: u.username, label: BADGES[badge].label }));
      setGrantName("");
      load();
      onChanged();
    } catch (err) {
      toast(err.status === 404 ? tr("There's no account called @{name}", { name }) : err.message);
    }
  };
  return (
    <section className="stack">
      <h3>{tr("Who has each badge")}</h3>
      <div className="tabs left" role="tablist">
        {HOLDER_TABS.map((b) => (
          <button key={b} role="tab" aria-selected={badge === b} className={badge === b ? "tab active" : "tab"} onClick={() => setBadge(b)}>
            {BADGES[b].label}
          </button>
        ))}
      </div>
      <div className="holder-tools">
        <input placeholder={tr("Search username or name")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr("Search badge holders")} />
        <form onSubmit={grant}>
          <input placeholder="@username" value={grantName} onChange={(e) => setGrantName(e.target.value)} aria-label={tr("Give the badge to")} />
          <button className="btn small primary" disabled={!grantName.trim()}>{tr("Give {label}", { label: BADGES[badge].label })}</button>
        </form>
      </div>
      <CardTable label={tr("People with this badge")} columns={[tr("User"), tr("Since"), ""]} empty={list?.length === 0 && (q ? tr("Nobody has this badge matching that search.") : tr("Nobody has this badge."))}>
        {list?.map((h) => (
          <tr key={h.user.id}>
            <td><Link to={`/${h.user.username}`} className="row gap plain"><Avatar user={h.user} size={28} /> <span><b>{h.user.username}</b><HumanBadge user={h.user} size={13} /><br /><span className="muted tiny">{h.user.display_name}</span></span></Link></td>
            <td className="small">{h.since ? new Date(h.since).toLocaleDateString(locale) : "—"}</td>
            <td className="nowrap"><button className="btn small" onClick={() => remove(h.user)}>{tr("Remove badge")}</button></td>
          </tr>
        ))}
      </CardTable>
    </section>
  );
}
