import { PasswordField } from "../components/SignupFields";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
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
export function DevLink({ link, label = "Open the link" }) {
  if (!link) return null;
  return (
    <p className="dev-note">
      Test mode: no email was sent. <Link to={localPath(link)}>{label}</Link>
    </p>
  );
}

function Shell({ children }) {
  return (
    <main className="auth-screen single">
      <section className="auth-panel">
        <Link to="/" className="plain center-block" aria-label="Human, home"><Brand size={44} /></Link>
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
      {state.status === "working" && <p className="muted center">Confirming your email…</p>}
      {state.status === "done" && (
        <div className="stack center">
          <span className="result-icon ok"><Icon name="check" size={28} /></span>
          <h1 className="auth-title">Email confirmed</h1>
          <p className="muted">{state.email} is verified. Thanks for keeping your account yours.</p>
          <Link className="btn primary" to="/">{user ? "Back to Human" : "Log in"}</Link>
        </div>
      )}
      {state.status === "failed" && (
        <div className="stack center">
          <span className="result-icon bad"><Icon name="close" size={28} /></span>
          <h1 className="auth-title">That link didn't work</h1>
          <p className="muted">{state.error}</p>
          <Link className="btn primary" to={user ? "/settings?s=account" : "/login"}>{user ? "Send a new link" : "Log in"}</Link>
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
          <h1 className="auth-title">Email summaries are off</h1>
          <p className="muted">We'll still email you about your account, such as password resets. You can turn summaries back on in Settings.</p>
          <Link className="btn primary" to="/">{user ? "Back to Human" : "Go to Human"}</Link>
        </div>
      ) : (
        <div className="stack center">
          <h1 className="auth-title">Turn off email summaries?</h1>
          <p className="muted">You won't get the round-up of notifications and new posts by email any more.</p>
          {state.error && <p className="error" role="alert">{state.error}</p>}
          <button className="btn primary" onClick={turnOff} disabled={state.status === "working"}>Turn off</button>
          <Link className="btn" to="/">Keep them</Link>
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
      <h1 className="auth-title">Choose a new password</h1>
      <p className="muted center small">You'll be signed out everywhere else, in case someone else knew the old one.</p>
      <form className="stack" onSubmit={submit}>
        <PasswordField fresh placeholder="New password" value={pw} onChange={setPw} autoFocus />
        <input type="password" aria-label="Type it again" placeholder="Type it again" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        {mismatch && <p role="alert" className="error">The two passwords don't match.</p>}
        <button className="btn primary" disabled={busy || pw.length < 8 || pw !== again}>Save and log in</button>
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
        <p className="muted">Password reset by email isn't set up on this site yet. Ask an admin to help you back in.</p>
        <button type="button" className="btn link" onClick={onBack}>Back to log in</button>
      </div>
    );
  }
  if (sent) {
    return (
      <div className="stack">
        <p>If <b>{sent.email}</b> has an account, a link to reset the password is on its way. It works for one hour.</p>
        <DevLink link={sent.dev_link} label="Open the reset link" />
        <button type="button" className="btn link" onClick={onBack}>Back to log in</button>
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
      <p className="muted small">Enter the email on your account and we'll send you a link to choose a new password.</p>
      <input aria-label="Email" placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoFocus />
      <button className="btn primary" disabled={busy || !email}>Send reset link</button>
      <button type="button" className="btn link" onClick={onBack}>Back to log in</button>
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
  if (!user?.email || user.email_verified || hidden) return null;
  const resend = async () => {
    setError("");
    try {
      setSent(await api("/auth/email/verify/send", { method: "POST" }));
    } catch (e) {
      setError(e.message);
    }
  };
  // Signing up sends the first link, so new people only have to look for it.
  const first = !sent && Date.now() - new Date(user.created_at).getTime() < DAY_MS;
  return (
    <div className="verify-bar" role="status">
      <Icon name="mail" size={16} />
      <span>
        {sent ? <>We sent a new link to <b>{user.email}</b>.</> : first ? <><span className="long">We emailed a link to <b>{user.email}</b>. Open it to confirm the address is yours.</span><span className="short">Open the link we emailed you.</span></> : <><span className="long">Confirm your email, <b>{user.email}</b>, so you can get back in if you forget your password.</span><span className="short">Confirm your email address.</span></>}
        {sent?.dev_link && <> Test mode: <Link to={localPath(sent.dev_link)}>open the link</Link>.</>}
        {error && <> {error}</>}
      </span>
      {!sent && <button className="btn small" onClick={resend}>{first ? "Send again" : "Send link"}</button>}
      <button className="verify-close" aria-label="Hide" onClick={() => { sessionStorage.setItem("verify-hidden", "1"); setHidden(true); }}>×</button>
    </div>
  );
}

/** The verified / not verified mark beside the email in Settings, with a resend button. */
export function EmailStatus() {
  const { user } = useAuth();
  const [sent, setSent] = useState(null);
  const [error, setError] = useState("");
  if (!user.email) return null;
  if (user.email_verified) return <span className="pill ok small-pill">Verified</span>;
  return (
    <span className="email-status">
      <span className="pill warn small-pill">Not verified</span>
      {sent ? (
        sent.dev_link ? <Link className="small" to={localPath(sent.dev_link)}>Open link (test mode)</Link> : <span className="muted small">Link sent</span>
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
          Send link
        </button>
      )}
      {error && <span role="alert" className="error small">{error}</span>}
    </span>
  );
}
