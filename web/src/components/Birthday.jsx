import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { COUNTRIES } from "../lib/countries";
import { tr } from "../lib/tr";
import Brand from "./Brand";

const ADULT = 18; // under this, a parent or guardian agrees too (api/src/routes/birthday.rs)
const MIN_AGE = 13; // the lowest anywhere

export const NOTHING_YET = { birth_date: "", country: "", guardian_ok: false };

const today = () => new Date().toISOString().slice(0, 10);

function age(born) {
  const [y, m, d] = born.split("-").map(Number);
  const [ty, tm, td] = today().split("-").map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

export const isMinor = (born) => !!born && age(born) < ADULT;

/** What's missing before the form can be sent, or "". */
export function birthdayProblem({ birth_date, country, guardian_ok }) {
  if (!birth_date) return tr("Enter your birthday");
  if (!country) return tr("Choose your country");
  // Someone too young everywhere hears that from the server. A parent agreeing wouldn't change it.
  if (isMinor(birth_date) && age(birth_date) >= MIN_AGE && !guardian_ok) return tr("Ask a parent or guardian to agree first");
  return "";
}

/** The birthday, the country (some have a higher minimum age), and for under-18s the box a parent or guardian agrees to. */
export function BirthdayField({ value, onChange }) {
  return (
    <>
      <label className="birthday-field">
        <span>{tr("Birthday")}</span>
        <input type="date" min="1905-01-01" max={today()} value={value.birth_date} autoComplete="bday" onChange={(e) => onChange({ ...value, birth_date: e.target.value, guardian_ok: false })} />
      </label>
      <label className="birthday-field">
        <span>{tr("Country")}</span>
        <select value={value.country} autoComplete="country" onChange={(e) => onChange({ ...value, country: e.target.value })}>
          <option value="" disabled>{tr("Where you live")}</option>
          {COUNTRIES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </label>
      {isMinor(value.birth_date) && (
        <label className="guardian-check small">
          <input type="checkbox" checked={value.guardian_ok} onChange={(e) => onChange({ ...value, guardian_ok: e.target.checked })} />
          <span>{tr("My parent or guardian has read the terms and privacy policy and agrees that I can use Human.")}</span>
        </label>
      )}
      <p className="muted small birthday-note">{tr("Nobody else sees these. Some countries have a higher minimum age.")}</p>
    </>
  );
}

/** Stands in front of the app for accounts that haven't given a birthday, such as new Google ones. */
export function BirthdayGate() {
  const { refresh, signOut } = useAuth();
  const [born, setBorn] = useState(NOTHING_YET);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    const problem = birthdayProblem(born);
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      await api("/me/birthday", { method: "POST", body: born });
      await refresh();
    } catch (err) {
      setError(err.message);
      setLocked(err.status === 403);
    }
    setBusy(false);
  };

  return (
    <main className="auth-screen single">
      <section className="auth-panel">
        <div className="center-block"><Brand size={44} /></div>
        <div className="auth-card glass-card">
          {locked ? (
            <div className="stack">
              <p role="alert">{error}.</p>
              <Link className="btn" to="/support/new?category=login" onClick={() => signOut()}>{tr("Contact support")}</Link>
              <button className="btn link small" onClick={() => signOut()}>{tr("Log out")}</button>
            </div>
          ) : (
            <form className="stack" onSubmit={save}>
              <h1 className="auth-title">{tr("When were you born?")}</h1>
              <BirthdayField value={born} onChange={setBorn} />
              <button className="btn primary" disabled={busy}>{tr("Continue")}</button>
              {error && <p className="error" role="alert">{error}</p>}
              <LegalNote />
              <button type="button" className="btn link small" onClick={() => signOut()}>{tr("Log out")}</button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}

export function LegalNote() {
  return (
    <p className="muted small center">
      {tr("By continuing you agree to the <a>terms</a> and <b>privacy policy</b>.", { a: (c) => <Link to="/terms">{c}</Link>, b: (c) => <Link to="/privacy">{c}</Link> })}
    </p>
  );
}
