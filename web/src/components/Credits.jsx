import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import { tr, trn } from "../lib/tr";
import HumanBadge from "./HumanBadge";

export const COOLDOWNS = [
  [0, tr("Off")],
  [60, tr("{m} min", { m: 1 })],
  [300, tr("{m} min", { m: 5 })],
  [1800, tr("{m} min", { m: 30 })],
  [3600, trn(1, "{n} hour", "{n} hours")],
];
export const cooldownLabel = (s) => (COOLDOWNS.find(([v]) => v === s) || [0, ""])[1];

/** "Made with @maya (photography) and @kai (styling)". */
export function CreditsLine({ p }) {
  const list = p.credits || [];
  if (!list.length) return null;
  return (
    <div className="credits-line">
      <span className="credits-label">{tr("Made with")}</span>
      {list.map((c, i) => (
        <span key={c.user.id} className={c.pending ? "credit pending" : "credit"} title={c.pending ? tr("Waiting for them to accept") : undefined}>
          <Link to={`/${c.user.username}`} className="plain strong">{c.user.username}</Link>
          <HumanBadge user={c.user} size={12} />
          <span className="credit-role">{c.role}</span>
          {c.pending && <span className="credit-wait">{tr("asked")}</span>}
          {i < list.length - 1 && <span className="credit-sep">·</span>}
        </span>
      ))}
    </div>
  );
}

/** Shown to someone who has been credited and hasn't answered yet. */
export function CreditRequest({ p, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  if (!p.credit_request || gone) return null;
  const accept = async () => {
    setBusy(true);
    try {
      onChanged(await api(`/posts/${p.id}/credit`, { method: "POST" }));
    } finally {
      setBusy(false);
    }
  };
  const decline = async () => {
    setBusy(true);
    await api(`/posts/${p.id}/credit`, { method: "DELETE" }).catch(() => {});
    setGone(true);
    onChanged({ ...p, credit_request: undefined, credits: p.credits.filter((c) => !c.pending || c.role !== p.credit_request) });
  };
  return (
    <div className="credit-request">
      <div>
        {tr("<a>{name}</a> credited you for <b>{role}</b>.", { name: p.author.username, role: p.credit_request, a: (c) => <b>{c}</b>, b: (c) => <span className="credit-role">{c}</span> })}
        <div className="muted tiny">{tr("Accept and it shows on the post and in the Credited tab on your profile.")}</div>
      </div>
      <div className="row gap">
        <button className="btn small" disabled={busy} onClick={decline}>{tr("Not me")}</button>
        <button className="btn primary small" disabled={busy} onClick={accept}>{tr("Accept")}</button>
      </div>
    </div>
  );
}

/** Pick collaborators and give each a role, while creating a post. */
export function CreditsEditor({ value, onChange }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState([]);
  const term = useDebounced(q);
  useEffect(() => {
    if (!term.trim()) return setFound([]);
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setFound(r)).catch(() => {});
    return () => (live = false);
  }, [term]);
  return (
    <div className="credits-editor">
      {value.map((c, i) => (
        <div key={c.user.id} className="credit-row">
          <span className="strong">@{c.user.username}</span>
          <input
            placeholder={tr("Their role, e.g. photography")}
            value={c.role}
            maxLength={40}
            onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)))}
          />
          <button onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label={tr("Remove credit")}>✕</button>
        </div>
      ))}
      {value.length < 10 && (
        <div className="tag-people">
          <input placeholder={tr("Credit someone who made this with you")} value={q} onChange={(e) => setQ(e.target.value)} />
          {found.length > 0 && q && (
            <div className="suggest">
              {found.slice(0, 6).map((u) => (
                <button key={u.id} onClick={() => { if (!value.find((c) => c.user.id === u.id)) onChange([...value, { user: u, role: "" }]); setQ(""); setFound([]); }}>
                  @{u.username} <span className="muted">{u.display_name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {value.length > 0 && <p className="muted tiny">{tr("Each person is asked first. Their name shows once they accept.")}</p>}
    </div>
  );
}

export function CooldownPicker({ value, onChange }) {
  return (
    <div className="cooldown-picker">
      <span className="grow">
        {tr("Slow comments")}
        <span className="muted tiny block">{tr("Each person can comment once every…")}</span>
      </span>
      <div className="seg">
        {COOLDOWNS.map(([v, label]) => (
          <button key={v} type="button" className={value === v ? "on" : ""} onClick={() => onChange(v)}>{label}</button>
        ))}
      </div>
    </div>
  );
}
