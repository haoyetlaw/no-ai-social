import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { copyText } from "../lib/clipboard";
import { saveFile } from "../lib/native";
import { tr, trn } from "../lib/tr";
import Icon from "./Icon";
import Modal from "./Modal";

/** A field for a 6-digit code, or a longer recovery code. */
function CodeField({ value, onChange, recovery = true }) {
  return (
    <label>
      {tr("Code from your authenticator app")}
      <input
        className="code-field" value={value} onChange={(e) => onChange(e.target.value)} placeholder="123 456" maxLength={24}
        inputMode={recovery ? "text" : "numeric"} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} autoFocus required
      />
    </label>
  );
}

const enough = (code) => code.replace(/[^a-z0-9]/gi, "").length >= 6;

function useSend() {
  const [state, setState] = useState({ busy: false, error: "" });
  const send = async (fn) => {
    setState({ busy: true, error: "" });
    try {
      await fn();
      setState({ busy: false, error: "" });
    } catch (e) {
      setState({ busy: false, error: e.message });
    }
  };
  return [state, send];
}

/** Asks for the code after any way of signing in (password, phone, Google, a reset link). */
export function SecondStepHost() {
  const [ticket, setTicket] = useState(null);
  const [code, setCode] = useState("");
  const [{ busy, error }, send] = useSend();
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    const ask = (e) => {
      setCode("");
      setTicket(e.detail);
    };
    window.addEventListener("second-step", ask);
    return () => window.removeEventListener("second-step", ask);
  }, []);
  if (!ticket) return null;
  const submit = (e) => {
    e.preventDefault();
    send(async () => {
      const res = await api("/auth/second-step", { method: "POST", body: { ticket, code } });
      setTicket(null);
      signIn(res);
      if (pathname === "/reset-password") navigate("/", { replace: true });
    });
  };
  return (
    <Modal title={tr("One more step")} onClose={() => setTicket(null)}>
      <form className="stack second-step" onSubmit={submit}>
        <CodeField value={code} onChange={setCode} />
        <button className="btn primary" disabled={busy || !enough(code)}>{tr("Log in")}</button>
        {error && <p className="error" role="alert">{error}</p>}
        <p className="muted small">{tr("Don't have your phone? Type one of your recovery codes instead.")}</p>
      </form>
    </Modal>
  );
}

function QrCode({ text }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    import("qr").then(({ encodeQR }) => setRows(encodeQR(text, "raw", { ecc: "medium", border: 2 }))).catch(() => {});
  }, [text]);
  if (!rows) return <div className="qr" aria-hidden="true" />;
  const path = rows.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  return (
    <svg className="qr" viewBox={`0 0 ${rows.length} ${rows.length}`} role="img" aria-label={tr("QR code for your authenticator app")} shapeRendering="crispEdges">
      <path d={path} />
    </svg>
  );
}

function RecoveryCodes({ codes, onDone }) {
  const { user } = useAuth();
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [{ busy, error }, send] = useSend();
  const save = () => {
    const text = tr("Human recovery codes for @{name}\nEach one signs you in once if you don't have your phone.\n\n{join}\n", { name: user.username, join: codes.join("\n") });
    send(async () => setSaved(await saveFile(new Blob([text], { type: "text/plain" }), `human-recovery-codes-${user.username}.txt`)));
  };
  return (
    <div className="stack">
      <p>{tr("<a>Save these recovery codes now.</a> Each one signs you in once if you lose your phone. You won't see them again.", { a: (c) => <b>{c}</b> })}</p>
      <ul className="recovery-codes">{codes.map((c) => <li key={c}>{c}</li>)}</ul>
      <div className="row gap wrap">
        <button type="button" className="btn" onClick={() => copyText(codes.join("\n")).then(setCopied)}>{copied ? tr("Copied") : tr("Copy")}</button>
        <button type="button" className="btn" onClick={save} disabled={busy}>{saved ? tr("Saved") : tr("Save as a file")}</button>
        <button type="button" className="btn primary" onClick={onDone}>{tr("I've saved them")}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** Settings > Sign-in details: turning the second step on and off. */
export function SecondStepForm({ done }) {
  const { user, refresh } = useAuth();
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState(null);
  const [left, setLeft] = useState(null);
  const [{ busy, error }, send] = useSend();
  useEffect(() => {
    if (user.second_step) api("/me/second-step").then((r) => setLeft(r.recovery_left)).catch(() => {});
  }, [user.second_step]);

  if (codes) return <RecoveryCodes codes={codes} onDone={() => refresh().then(done)} />;

  if (user.second_step) {
    const act = (path, after) => send(async () => after(await api(path, { method: "POST", body: { code } })));
    return (
      <form className="stack" onSubmit={(e) => { e.preventDefault(); act("/me/second-step/recovery", (r) => setCodes(r.recovery_codes)); }}>
        <p className="muted small">{tr("Logging in takes your password and a code from your phone.")}{left !== null && ` ${trn(left, "You have {n} recovery code left.", "You have {n} recovery codes left.")}`}</p>
        <CodeField value={code} onChange={setCode} />
        <div className="row gap wrap">
          <button className="btn" disabled={busy || !enough(code)}>{tr("Get new recovery codes")}</button>
          <button type="button" className="btn danger" disabled={busy || !enough(code)} onClick={() => act("/me/second-step/off", () => refresh().then(done))}>{tr("Turn off")}</button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    );
  }

  if (!setup) {
    return (
      <form className="stack" onSubmit={(e) => { e.preventDefault(); send(async () => setSetup(await api("/me/second-step/start", { method: "POST", body: { password } }))); }}>
        <p className="muted small">{tr("After your password, you'll type a code from an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password. Someone who learns your password still can't get in.")}</p>
        {user.has_password && <label>{tr("Current password")}<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>}
        <div><button className="btn primary" disabled={busy}>{tr("Set it up")}</button></div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    );
  }
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); send(async () => setCodes((await api("/me/second-step/confirm", { method: "POST", body: { code } })).recovery_codes)); }}>
      <p>{tr("1. Scan this with your authenticator app.")}</p>
      <QrCode text={setup.uri} />
      <p className="muted small">{tr("On this phone? <a>Open it in your app</a>, or type this key: <b>{key}</b>", { a: (c) => <a href={setup.uri}>{c}</a>, key: setup.secret.match(/.{1,4}/g).join(" "), b: (c) => <code className="setup-key">{c}</code> })}</p>
      <p>{tr("2. Type the code it shows.")}</p>
      <CodeField value={code} onChange={setCode} recovery={false} />
      <p className="muted small">{tr("Your other devices will be signed out.")}</p>
      <div><button className="btn primary" disabled={busy || !enough(code)}>{tr("Turn on")}</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** At the top of the admin dashboard until this admin has a second step. */
export function SecondStepNudge() {
  const { user } = useAuth();
  if (!user || user.second_step) return null;
  return (
    <div className="attention second-step-nudge" role="note">
      <Icon name="shieldAlert" size={18} />
      <span className="grow">{tr("Your account is protected by one step only. Add a code from your phone, so a stolen password isn't enough.")}</span>
      <Link className="btn small primary" to="/settings?s=account&focus=second-step">{tr("Set it up")}</Link>
    </div>
  );
}
