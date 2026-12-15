import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import HumanBadge from "./HumanBadge";

export const COOLDOWNS = [
  [0, "Off"],
  [60, "1 min"],
  [300, "5 min"],
  [1800, "30 min"],
  [3600, "1 hour"],
];
export const cooldownLabel = (s) => (COOLDOWNS.find(([v]) => v === s) || [0, ""])[1];

/** "Made with @maya (photography) and @kai (styling)". */
export function CreditsLine({ p }) {
  const list = p.credits || [];
  if (!list.length) return null;
  return (
    <div className="credits-line">
      <span className="credits-label">Made with</span>
      {list.map((c, i) => (
        <span key={c.user.id} className={c.pending ? "credit pending" : "credit"} title={c.pending ? "Waiting for them to accept" : undefined}>
          <Link to={`/${c.user.username}`} className="plain strong">{c.user.username}</Link>
          <HumanBadge user={c.user} size={12} />
          <span className="credit-role">{c.role}</span>
          {c.pending && <span className="credit-wait">asked</span>}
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
        <b>{p.author.username}</b> credited you for <span className="credit-role">{p.credit_request}</span>.
        <div className="muted tiny">Accept and it shows on the post and in the Credited tab on your profile.</div>
      </div>
      <div className="row gap">
        <button className="btn small" disabled={busy} onClick={decline}>Not me</button>
        <button className="btn primary small" disabled={busy} onClick={accept}>Accept</button>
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
            placeholder="Their role, e.g. photography"
            value={c.role}
            maxLength={40}
            onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)))}
          />
          <button onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label="Remove credit">✕</button>
        </div>
      ))}
      {value.length < 10 && (
        <div className="tag-people">
          <input placeholder="Credit someone who made this with you" value={q} onChange={(e) => setQ(e.target.value)} />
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
      {value.length > 0 && <p className="muted tiny">Each person is asked first. Their name shows once they accept.</p>}
    </div>
  );
}

export function CooldownPicker({ value, onChange }) {
  return (
    <div className="cooldown-picker">
      <span className="grow">
        Slow comments
        <span className="muted tiny block">Each person can comment once every…</span>
      </span>
      <div className="seg">
        {COOLDOWNS.map(([v, label]) => (
          <button key={v} type="button" className={value === v ? "on" : ""} onClick={() => onChange(v)}>{label}</button>
        ))}
      </div>
    </div>
  );
}
