import { useEffect, useId, useState } from "react";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import { tr, trn } from "../lib/tr";
import Icon from "./Icon";

const MIN_PASSWORD = 8;

/** What's wrong with a username, in words, or "" when the rules are met. Same rules as the server. */
export function usernameProblem(name) {
  const u = name.trim().toLowerCase();
  const bad = u.match(/[^a-z0-9_.]/);
  if (bad) return bad[0] === " " ? tr("No spaces. Try an underscore or a dot") : tr("“{bad}” can't be used. Letters, numbers, underscores and dots only", { bad: bad[0] });
  if (u.startsWith(".") || u.endsWith(".")) return tr("It can't start or end with a dot");
  if (u.includes("..")) return tr("It can't have two dots in a row");
  if (u.length < 3) return tr("At least 3 characters");
  if (u.length > 30) return tr("At most 30 characters");
  return "";
}

/** A username made from someone's name: "José Álvarez" gives "jose.alvarez". "" when it has no Latin letters. */
export function suggestUsername(name) {
  const u = name.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, ".").slice(0, 30).replace(/^\.+|\.+$/g, "");
  return u.length < 3 ? "" : u;
}

/** The line under a field. Announced when it settles, not on every key. */
function Hint({ id, tone, children }) {
  return (
    <p id={id} className={`field-hint ${tone || ""}`} role="status">
      {tone === "ok" && <Icon name="ok" size={15} />}
      {tone === "bad" && <Icon name="alert" size={15} />}
      <span>{children}</span>
    </p>
  );
}

/**
 * A username box that checks the name while you type: first the rules, then whether it's free.
 * `current` is the name the person already has, which always counts as fine.
 */
export function UsernameField({ value, onChange, current, autoFocus, placeholder = tr("Username") }) {
  const id = useId();
  const name = value.trim().toLowerCase();
  const problem = usernameProblem(name);
  const settled = useDebounced(name, 350);
  const [answer, setAnswer] = useState(null); // { name, available, reason, suggestion }
  useEffect(() => {
    if (!settled || settled === current || usernameProblem(settled)) return;
    const ctrl = new AbortController();
    // If the check itself fails, say nothing: signing up checks again.
    api(`/usernames/${encodeURIComponent(settled)}`, { signal: ctrl.signal }).then((r) => setAnswer({ ...r, name: settled }), () => {});
    return () => ctrl.abort();
  }, [settled, current]);

  const known = answer?.name === name ? answer : null;
  const typing = settled !== name;
  let hint = { text: tr("Letters, numbers, underscores and dots") };
  if (name && name !== current) {
    // "At least 3 characters" is no news to someone who is still typing the second one.
    if (problem) hint = { text: problem, tone: typing && name.length < 3 ? "" : "bad" };
    else if (known?.available) hint = { text: tr("@{name} is free", { name }), tone: "ok" };
    else if (known) hint = { text: known.reason, tone: "bad", suggestion: known.suggestion };
    else hint = { text: tr("Checking…") };
  }
  return (
    <div className="checked-field">
      <input
        aria-label={tr("Username")} placeholder={placeholder} value={value} autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.toLowerCase())}
        autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        aria-describedby={id} aria-invalid={hint.tone === "bad"}
      />
      <Hint id={id} tone={hint.tone}>
        {hint.text}
        {hint.suggestion && <>. <button type="button" className="linkish" onClick={() => onChange(hint.suggestion)}>{tr("Use @{suggestion}", { suggestion: hint.suggestion })}</button></>}
      </Hint>
    </div>
  );
}

const COMMON = /^(password|passw0rd|qwerty|azerty|iloveyou|letmein|welcome|admin|abc123|football|monkey|dragon|123456|111111|000000)/i;

/** Says why a password that is long enough is still a poor one, or "". */
function weakness(password, about) {
  const p = password.toLowerCase();
  if (new Set(p).size < 4) return tr("Easy to guess: it repeats the same few characters");
  if (COMMON.test(p)) return tr("Easy to guess: many people use passwords like this");
  if (about.some((a) => a && a.length > 2 && p.includes(a.toLowerCase()))) return tr("Easy to guess: it contains your name or email");
  return "";
}

/** A password box with a Show button. With `fresh` it also checks a new password as you type. */
export function PasswordField({ value, onChange, fresh = false, about = [], placeholder = tr("Password"), autoFocus }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const missing = MIN_PASSWORD - [...value].length;
  const weak = weakness(value, about);
  let hint = { text: tr("At least {min} characters", { min: MIN_PASSWORD }) };
  if (value && missing > 0) hint = { text: trn(missing, "{n} more character", "{n} more characters") };
  else if (value && weak) hint = { text: weak, tone: "warn" };
  else if (value) hint = { text: tr("Long enough"), tone: "ok" };
  return (
    <div className="checked-field">
      <div className="password-box">
        <input
          aria-label={placeholder} placeholder={placeholder} type={shown ? "text" : "password"} value={value} autoFocus={autoFocus}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={fresh ? "new-password" : "current-password"} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          aria-describedby={fresh ? id : undefined}
        />
        <button type="button" onClick={() => setShown(!shown)} aria-label={shown ? tr("Hide password") : tr("Show password")}>{shown ? tr("Hide") : tr("Show")}</button>
      </div>
      {fresh && <Hint id={id} tone={hint.tone}>{hint.text}</Hint>}
    </div>
  );
}

export const passwordProblem = (p) => ([...p].length < MIN_PASSWORD ? tr("Your password needs at least {min} characters", { min: MIN_PASSWORD }) : "");
