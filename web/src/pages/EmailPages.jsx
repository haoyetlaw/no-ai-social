import { PasswordField } from "../components/SignupFields";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { tr } from "../lib/tr";
import Brand from "../components/Brand";
import Icon from "../components/Icon";

/** Turns a link from a test-mode email into an in-app path, whatever host PUBLIC_URL names. */
function localPath(link) {
  try {
    const u = new URL(link);
    return u.pathname + u.search;
  } catch {
    return link;
  }
}

/** Shown instead of sending an email when the server has no email provider (test mode). */
export function DevLink({ link, label = tr("Open the link") }) {
  if (!link) return null;
  return (
    <p className="dev-note">
      {tr("Test mode: no email was sent. <a>{label}</a>", { label, a: (c) => <Link to={localPath(link)}>{c}</Link> })}
    </p>
  );
}

function Shell({ children }) {
  return (
    <main className="auth-screen single">
      <section className="auth-panel">
        <Link to="/" className="plain center-block" aria-label={tr("Human, home")}><Brand size={44} /></Link>
        <div className="auth-card glass-card">{children}</div>
      </section>
    </main>
  );
}

/** /verify-email?token=… from the verification email. Works signed in or out. */
export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const { user, refresh } = useAuth();
  const [state, setState] = useState({ status: "working" });
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return; // links work once, so never send twice (React dev mode runs effects twice)
    once.current = true;
    api("/auth/email/verify", { method: "POST", body: { token: params.get("token") || "" } })
      .then((r) => {
        setState({ status: "done", email: r.email });
        refresh();
      })
      .catch((e) => setState({ status: "failed", error: e.message }));
  }, [params, refresh]);
  return (
    <Shell>
      {state.status === "working" && <p className="muted center">{tr("Confirming your email…")}</p>}
      {state.status === "done" && (
        <div className="stack center">
          <span className="result-icon ok"><Icon name="check" size={28} /></span>
          <h1 className="auth-title">{tr("Email confirmed")}</h1>
          <p className="muted">{tr("{email} is verified. Thanks for keeping your account yours.", { email: state.email })}</p>
          <Link className="btn primary" to="/">{user ? tr("Back to Human") : tr("Log in")}</Link>
        </div>
      )}
      {state.status === "failed" && (
        <div className="stack center">
          <span className="result-icon bad"><Icon name="close" size={28} /></span>
          <h1 className="auth-title">{tr("That link didn't work")}</h1>
          <p className="muted">{state.error}</p>
          <Link className="btn primary" to={user ? "/settings?s=account" : "/login"}>{user ? tr("Send a new link") : tr("Log in")}</Link>
        </div>
      )}
    </Shell>
  );
}

/** /unsubscribe?token=… from an email summary. Asks first: mail scanners open every link. */
export function UnsubscribePage() {
  const [params] = useSearchParams();
  const { user, refresh } = useAuth();
  const [state, setState] = useState({ status: "ask" });
  const turnOff = async () => {
    setState({ status: "working" });
    try {
      await api(`/email/unsubscribe?token=${encodeURIComponent(params.get("token") || "")}`, { method: "POST" });
      setState({ status: "done" });
      if (user) refresh();
    } catch (e) {
      setState({ status: "ask", error: e.message });
    }
  };
  return (
    <Shell>
      {state.status === "done" ? (
        <div className="stack center">
          <span className="result-icon ok"><Icon name="check" size={28} /></span>
          <h1 className="auth-title">{tr("Email summaries are off")}</h1>
          <p className="muted">{tr("We'll still email you about your account, such as password resets. You can turn summaries back on in Settings.")}</p>
          <Link className="btn primary" to="/">{user ? tr("Back to Human") : tr("Go to Human")}</Link>
        </div>
      ) : (
        <div className="stack center">
          <h1 className="auth-title">{tr("Turn off email summaries?")}</h1>
          <p className="muted">{tr("You won't get the round-up of notifications and new posts by email any more.")}</p>
          {state.error && <p className="error" role="alert">{state.error}</p>}
          <button className="btn primary" onClick={turnOff} disabled={state.status === "working"}>{tr("Turn off")}</button>
          <Link className="btn" to="/">{tr("Keep them")}</Link>
        </div>
      )}
    </Shell>
  );
}

/** /reset-password?token=… from the reset email. */
export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const { signIn } = useAuth();
  const navigate = useNavigate();
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mismatch = again && pw !== again;
  const submit = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await api("/auth/password/reset", { method: "POST", body: { token: params.get("token") || "", new_password: pw } });
      signIn(res);
      navigate("/", { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <h1 className="auth-title">{tr("Choose a new password")}</h1>
      <p className="muted center small">{tr("You'll be signed out everywhere else, in case someone else knew the old one.")}</p>
      <form className="stack" onSubmit={submit}>
        <PasswordField fresh placeholder={tr("New password")} value={pw} onChange={setPw} autoFocus />
        <input type="password" aria-label={tr("Type it again")} placeholder={tr("Type it again")} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        {mismatch && <p role="alert" className="error">{tr("The two passwords don't match.")}</p>}
        <button className="btn primary" disabled={busy || pw.length < 8 || pw !== again}>{tr("Save and log in")}</button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </Shell>
  );
}

/** "Forgot password?" on the log in card. */
export function ForgotPassword({ onBack, enabled }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!enabled) {
    return (
      <div className="stack">
        <p className="muted">{tr("Password reset by email isn't set up on this site yet. Ask an admin to help you back in.")}</p>
        <button type="button" className="btn link" onClick={onBack}>{tr("Back to log in")}</button>
      </div>
    );
  }
  if (sent) {
    return (
      <div className="stack">
        <p>{tr("If <a>{email}</a> has an account, a link to reset the password is on its way. It works for one hour.", { email: sent.email, a: (c) => <b>{c}</b> })}</p>
        <DevLink link={sent.dev_link} label={tr("Open the reset link")} />
        <button type="button" className="btn link" onClick={onBack}>{tr("Back to log in")}</button>
      </div>
    );
  }
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setError("");
        setBusy(true);
        try {
          const r = await api("/auth/password/forgot", { method: "POST", body: { email } });
          setSent({ email, dev_link: r.dev_link });
        } catch (err) {
          setError(err.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted small">{tr("Enter the email on your account and we'll send you a link to choose a new password.")}</p>
      <input aria-label={tr("Email")} placeholder={tr("Email")} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoFocus />
      <button className="btn primary" disabled={busy || !email}>{tr("Send reset link")}</button>
      <button type="button" className="btn link" onClick={onBack}>{tr("Back to log in")}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

const DAY_MS = 86400000;

/** Asks people with an unverified email to confirm it. Hides for the session when closed. */
export function VerifyBanner() {
  const { user } = useAuth();
  const [hidden, setHidden] = useState(() => sessionStorage.getItem("verify-hidden") === "1");
  const [sent, setSent] = useState(null);
  const [error, setError] = useState("");
  const [config, setConfig] = useState(null);
  const needed = !!user?.email && !user.email_verified && !hidden;
  useEffect(() => {
    if (needed) api("/auth/config").then(setConfig).catch(() => {});
  }, [needed]);
  // Without an email provider there is nothing to open, unless test mode shows the link here.
  if (!needed || !config || !(config.email_enabled || config.email_dev_mode)) return null;
  const resend = async () => {
    setError("");
    try {
      setSent(await api("/auth/email/verify/send", { method: "POST" }));
    } catch (e) {
      setError(e.message);
    }
  };
  // Signing up sends the first link, so new people only have to look for it.
  const first = config.email_enabled && !sent && Date.now() - new Date(user.created_at).getTime() < DAY_MS;
  return (
    <div className="verify-bar" role="status">
      <Icon name="mail" size={16} />
      <span>
        {sent ? <>{tr("We sent a new link to <a>{email}</a>.", { email: user.email, a: (c) => <b>{c}</b> })}</> : first ? <><span className="long">{tr("We emailed a link to <a>{email}</a>. Open it to confirm the address is yours.", { email: user.email, a: (c) => <b>{c}</b> })}</span><span className="short">{tr("Open the link we emailed you.")}</span></> : <><span className="long">{tr("Confirm your email, <a>{email}</a>, so you can get back in if you forget your password.", { email: user.email, a: (c) => <b>{c}</b> })}</span><span className="short">{tr("Confirm your email address.")}</span></>}
        {sent?.dev_link && <> {tr("Test mode: <a>open the link</a>.", { a: (c) => <Link to={localPath(sent.dev_link)}>{c}</Link> })}</>}
        {error && <> {error}</>}
      </span>
      {!sent && <button className="btn small" onClick={resend}>{first ? tr("Send again") : tr("Send link")}</button>}
      <button className="verify-close" aria-label={tr("Hide")} onClick={() => { sessionStorage.setItem("verify-hidden", "1"); setHidden(true); }}>×</button>
    </div>
  );
}

/** The verified / not verified mark beside the email in Settings, with a resend button. */
export function EmailStatus() {
  const { user } = useAuth();
  const [sent, setSent] = useState(null);
  const [error, setError] = useState("");
  if (!user.email) return null;
  if (user.email_verified) return <span className="pill ok small-pill">{tr("Verified")}</span>;
  return (
    <span className="email-status">
      <span className="pill warn small-pill">{tr("Not verified")}</span>
      {sent ? (
        sent.dev_link ? <Link className="small" to={localPath(sent.dev_link)}>{tr("Open link (test mode)")}</Link> : <span className="muted small">{tr("Link sent")}</span>
      ) : (
        <button
          type="button"
          className="btn link small"
          onClick={async (e) => {
            e.stopPropagation();
            try {
              setSent(await api("/auth/email/verify/send", { method: "POST" }));
            } catch (err) {
              setError(err.message);
            }
          }}
        >
          {tr("Send link")}
        </button>
      )}
      {error && <span role="alert" className="error small">{error}</span>}
    </span>
  );
}
