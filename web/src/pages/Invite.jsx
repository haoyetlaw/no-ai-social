import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { rememberInvite } from "../lib/invite";
import { useTitle } from "../lib/nav";
import Avatar from "../components/Avatar";
import Brand from "../components/Brand";
import { toast } from "../components/PostCard";

/** /invite/:code, the link a friend sent. */
export default function Invite() {
  const { code } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [from, setFrom] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const name = from && (from.display_name || from.username);
  useTitle(from && `${name} invited you`);
  const path = `/invites/${encodeURIComponent(code)}`;
  useEffect(() => {
    api(path).then((r) => setFrom(r.from)).catch(setError);
  }, [path]);

  const join = () => {
    rememberInvite(code);
    navigate("/signup");
  };
  const follow = async () => {
    setBusy(true);
    try {
      const r = await api(path, { method: "POST" });
      if (!r.connected) await api(`/users/${from.username}/follow`, { method: "POST" });
      navigate(`/${from.username}`, { replace: true });
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };

  return (
    <main className="auth-screen single">
      <section className="auth-panel">
        <Link to="/" className="plain center-block" aria-label="Human, home"><Brand size={44} /></Link>
        <div className="auth-card glass-card stack center">
          {error ? (
            <>
              <h1 className="auth-title">{error.status === 404 ? "This invite has ended" : "Couldn't open the invite"}</h1>
              <p className="muted">{error.message}</p>
              <Link className="btn primary" to={user ? "/" : "/signup"}>{user ? "Back to Human" : "Join anyway"}</Link>
            </>
          ) : !from ? (
            <p className="muted" aria-busy="true">Opening your invite…</p>
          ) : (
            <>
              <span className="center-block"><Avatar user={from} size={96} /></span>
              <h1 className="auth-title">{user?.id === from.id ? "This is your invite link" : `${name} invited you to Human`}</h1>
              {user?.id === from.id ? (
                <>
                  <p className="muted">Send it to a friend. When they join with it, you'll follow each other.</p>
                  <Link className="btn primary" to="/">Back to Human</Link>
                </>
              ) : user ? (
                <button className="btn primary" disabled={busy} onClick={follow}>Follow {from.username}</button>
              ) : (
                <>
                  <p className="muted">A place for photos, videos and words made by people, with no AI and no algorithm. Join and you'll follow each other straight away.</p>
                  <button className="btn primary" onClick={join}>Create an account</button>
                  <Link className="btn" to={`/${from.username}`}>See their profile first</Link>
                </>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  );
}
