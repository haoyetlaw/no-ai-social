import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { tr } from "../lib/tr";
import Brand from "../components/Brand";
import { GoogleAuth } from "./AuthPage";

/**
 * A link only the Human app opens. Chrome's intent: form names the app, so no other app on the
 * phone can catch the code by claiming the same scheme.
 */
const appLink = (code) =>
  `intent://signin?code=${encodeURIComponent(code)}#Intent;scheme=app.human.social;package=app.human.social;end`;

/**
 * Opened in the phone's browser by the Android app: signs in with Google here, then hands a
 * one-time code back to the app. The browser itself is not signed in.
 * The server's half is api/src/routes/app_signin.rs.
 */
export default function AppSignIn() {
  const [params] = useSearchParams();
  const challenge = params.get("challenge") || "";
  const [config, setConfig] = useState(null);
  const [error, setError] = useState("");
  const [code, setCode] = useState("");

  useEffect(() => {
    api("/auth/config").then(setConfig).catch((e) => setError(e.message));
  }, []);

  const send = async (google) => {
    const res = await api("/auth/app/google", { method: "POST", body: { challenge, ...google } });
    setCode(res.code);
    // Browsers may want a tap before they open an app; the button below is for that.
    window.location.href = appLink(res.code);
  };

  return (
    <div className="auth-screen single">
      <section className="auth-panel">
        <div className="auth-card glass-card">
          <Brand as="h1" size="44px" />
          {!challenge ? (
            <p className="muted center">{tr("Open the Human app and tap Continue with Google to sign in.")}</p>
          ) : code ? (
            <div className="stack">
              <h2 className="auth-title">{tr("You're signed in")}</h2>
              <a className="btn primary" href={appLink(code)}>{tr("Go back to the app")}</a>
              <p className="muted small center">{tr("Then you can close this page. The button works for two minutes.")}</p>
            </div>
          ) : (
            <div className="stack">
              <h2 className="auth-title">{tr("Sign in to the Human app")}</h2>
              <p className="muted small center">{tr("Only continue if you just tapped Continue with Google in the app on this phone.")}</p>
              {config && (config.google_enabled ? <GoogleAuth config={config} send={send} /> : <p className="muted center">{tr("Google sign-in isn't set up on this server. Use your email in the app.")}</p>)}
              {error && <p role="alert" className="error">{error}</p>}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
