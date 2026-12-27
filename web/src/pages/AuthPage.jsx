import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { BirthdayField, birthdayProblem, LegalNote, NOTHING_YET } from "../components/Birthday";
import Brand from "../components/Brand";
import { PasswordField, passwordProblem, suggestUsername, UsernameField, usernameProblem } from "../components/SignupFields";
import { useAuth } from "../lib/auth";
import { isNative, startGoogleSignIn } from "../lib/native";
import { ForgotPassword } from "./EmailPages";

export default function AuthPage({ mode }) {
  const [method, setMethod] = useState("email");
  const [config, setConfig] = useState(null);
  const signup = mode === "signup";

  useEffect(() => {
    api("/auth/config").then(setConfig).catch(() => setConfig({}));
  }, []);

  return (
    <main className="auth-screen">
      <div className="aurora" aria-hidden="true"><span /><span /><span /></div>
      <section className="auth-hero">
        <Brand as="h1" className="hero-title" size="clamp(72px, 10vw, 132px)" />
        <p className="hero-sub">Everything here was made by a person.</p>
        <ul className="hero-points">
          <li>No AI images, no AI words. Members flag anything that looks generated.</li>
          <li>A feed in plain time order, with no algorithm deciding what you see</li>
          <li>It ends. When you've seen everything new, it tells you and lets you go.</li>
        </ul>
        <span className="hero-note">made by hand, for humans</span>
      </section>
      <section className="auth-panel">
        <div className="auth-card glass-card">
          <h2 className="auth-title">{signup ? "Create your account" : "Welcome back"}</h2>
          <p className="muted center small">{signup ? "It takes less than a minute." : "Log in to see what your friends are sharing."}</p>
          <div className="segmented full" role="tablist" aria-label="How to sign in">
            {["email", "phone", "google"].filter((m) => m === "email" || !config || config[`${m}_enabled`]).map((m) => (
              <button key={m} role="tab" aria-selected={method === m} className={method === m ? "on" : ""} onClick={() => setMethod(m)}>
                {m === "email" ? "Email" : m === "phone" ? "Phone" : "Google"}
              </button>
            ))}
          </div>
          <div key={method} className="fade-in">
            {method === "email" && (signup ? <EmailSignup /> : <EmailLogin resetEnabled={config?.password_reset_enabled !== false} />)}
            {method === "phone" && <PhoneAuth />}
            {method === "google" && config && (isNative ? <GoogleInApp config={config} /> : <GoogleAuth config={config} />)}
          </div>
          {(signup || method !== "email") && <LegalNote />}
        </div>
        <p className="auth-switch">
          {signup ? (
            <>Have an account? <Link to="/login">Log in</Link></>
          ) : (
            <>New to Human? <Link to="/signup">Create an account</Link></>
          )}
        </p>
        <p className="auth-switch small">
          <Link to="/">Look around first</Link> · <Link to="/help">Help</Link> · <Link to="/support/new?category=login">Trouble signing in?</Link> · <Link to="/privacy">Privacy</Link> · <Link to="/terms">Terms</Link>
        </p>
      </section>
    </main>
  );
}

function useSubmit() {
  const { signIn } = useAuth();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (fn) => {
    setError("");
    setBusy(true);
    try {
      const res = await fn();
      if (res?.user) signIn(res);
      return res;
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return { run, error, busy };
}

function EmailLogin({ resetEnabled }) {
  const { run, error, busy } = useSubmit();
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [forgot, setForgot] = useState(false);
  if (forgot) return <ForgotPassword enabled={resetEnabled} onBack={() => setForgot(false)} />;
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => api("/auth/login", { method: "POST", body: { identifier, password } }));
      }}
    >
      <input aria-label="Username or email" placeholder="Username or email" value={identifier} onChange={(e) => setIdentifier(e.target.value)} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <PasswordField value={password} onChange={setPassword} />
      <button className="btn primary" disabled={busy || !identifier || !password}>Log in</button>
      <button type="button" className="btn link small" onClick={() => setForgot(true)}>Forgot password?</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function EmailSignup() {
  const { run, error, busy } = useSubmit();
  const [f, setF] = useState({ email: "", display_name: "", username: "", password: "" });
  const [born, setBorn] = useState(NOTHING_YET);
  const [missing, setMissing] = useState("");
  const [ownName, setOwnName] = useState(false); // they typed a username themselves
  const put = (k) => (v) => setF((now) => ({ ...now, [k]: v }));
  const setName = (e) => {
    const display_name = e.target.value;
    setF((now) => ({ ...now, display_name, ...(ownName ? {} : { username: suggestUsername(display_name) }) }));
  };
  const set = (k) => (e) => put(k)(e.target.value);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        const problem = !f.username ? "Pick a username" : usernameProblem(f.username) ? "Fix your username first" : passwordProblem(f.password) || birthdayProblem(born);
        setMissing(problem);
        if (problem) return;
        run(() => api("/auth/register", { method: "POST", body: { ...f, ...born } }));
      }}
    >
      <input aria-label="Email" placeholder="Email" type="email" value={f.email} onChange={set("email")} autoComplete="email" />
      <input aria-label="Full name" placeholder="Full name" value={f.display_name} onChange={setName} autoComplete="name" />
      <UsernameField value={f.username} onChange={(v) => { setOwnName(!!v); put("username")(v); }} />
      <PasswordField fresh placeholder="Password" value={f.password} onChange={put("password")} about={[f.username, f.email.split("@")[0]]} />
      <BirthdayField value={born} onChange={setBorn} />
      <button className="btn primary" disabled={busy}>Sign up</button>
      {(missing || error) && <p className="error" role="alert">{missing || error}</p>}
    </form>
  );
}

function PhoneAuth() {
  const { run, error, busy } = useSubmit();
  const [step, setStep] = useState("phone");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [devCode, setDevCode] = useState("");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [ownName, setOwnName] = useState(false);

  const sendCode = () =>
    run(async () => {
      const res = await api("/auth/phone/start", { method: "POST", body: { phone } });
      setDevCode(res.dev_code || "");
      setStep("code");
    });

  const verify = (extra = {}) =>
    run(async () => {
      const res = await api("/auth/phone/verify", { method: "POST", body: { phone, code, ...extra } });
      if (res.needs_profile) setStep("profile");
      return res;
    });

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === "phone") sendCode();
        else if (step === "code") verify();
        else verify({ username, display_name: displayName });
      }}
    >
      {step === "phone" && (
        <>
          <input aria-label="Phone number" placeholder="Phone number, like +60123456789" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" />
          <button className="btn primary" disabled={busy || !phone}>Send code</button>
        </>
      )}
      {step === "code" && (
        <>
          <p className="muted">Enter the 6-digit code sent to {phone}.</p>
          {devCode && <p className="dev-note">Test mode, no SMS sent. Your code is <b>{devCode}</b></p>}
          <input aria-label="6-digit code" placeholder="123456" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" />
          <button className="btn primary" disabled={busy || code.length < 6}>Continue</button>
          <button type="button" className="btn link" onClick={() => setStep("phone")}>Use a different number</button>
        </>
      )}
      {step === "profile" && (
        <>
          <p className="muted">New here? Pick a username to finish signing up.</p>
          <input aria-label="Full name" placeholder="Full name" value={displayName} onChange={(e) => { setDisplayName(e.target.value); if (!ownName) setUsername(suggestUsername(e.target.value)); }} />
          <UsernameField value={username} onChange={(v) => { setOwnName(!!v); setUsername(v); }} />
          <button className="btn primary" disabled={busy || !!usernameProblem(username)}>Create account</button>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** In the Android app: signs in through the phone's browser, because Google refuses to do it here. */
function GoogleInApp({ config }) {
  const { run, error, busy } = useSubmit();
  // Google only works on https addresses, so not on a home server's http://192.168….
  const allowed = window.isSecureContext || config.google_dev_mode;
  if (!allowed) {
    return <p className="muted small center">Google only allows signing in to servers with an https address, and this one is on plain http. Use your email here.</p>;
  }
  return (
    <div className="stack">
      <button className="btn primary" disabled={busy} onClick={() => run(startGoogleSignIn)}>Continue with Google</button>
      <p className="muted small center">This opens your browser to sign in, then brings you back here.</p>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}

const signInHere = (google) => api("/auth/google", { method: "POST", body: google });

/** `send` gets what Google returned and passes it to the server. */
export function GoogleAuth({ config, send = signInHere }) {
  const { run, error, busy } = useSubmit();
  const buttonRef = useRef(null);
  const [devEmail, setDevEmail] = useState("");
  const [devName, setDevName] = useState("");

  useEffect(() => {
    if (!config.google_client_id) return;
    const render = () => {
      window.google.accounts.id.initialize({
        client_id: config.google_client_id,
        callback: (resp) => run(() => send({ credential: resp.credential })),
      });
      window.google.accounts.id.renderButton(buttonRef.current, { theme: "outline", size: "large", width: 300 });
    };
    if (window.google?.accounts) return render();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = render;
    document.body.appendChild(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.google_client_id]);

  if (config.google_client_id) {
    return (
      <div className="stack center">
        <div ref={buttonRef} />
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    );
  }

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => send({ dev_email: devEmail, dev_name: devName }));
      }}
    >
      <p className="dev-note">Test mode: Google isn't set up yet, so this pretends Google said you are this person.</p>
      <input aria-label="Google email" placeholder="Google email" type="email" value={devEmail} onChange={(e) => setDevEmail(e.target.value)} />
      <input aria-label="Name" placeholder="Name" value={devName} onChange={(e) => setDevName(e.target.value)} />
      <button className="btn primary" disabled={busy || !devEmail}>Continue with Google</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
