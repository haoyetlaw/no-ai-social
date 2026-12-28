import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { rememberInvite } from "../lib/invite";
import { useTitle } from "../lib/nav";
import { tr } from "../lib/tr";
import Avatar from "../components/Avatar";
import Brand from "../components/Brand";
import { toast } from "../components/PostCard";

/** /invite/:code, the link a friend sent. */
export default function Invite() {
  const { code } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const from = invite?.from;
  const name = from && (from.display_name || from.username);
  useTitle(from && tr("{name} invited you", { name }));
  const path = `/invites/${encodeURIComponent(code)}`;
  useEffect(() => {
    api(path).then(setInvite).catch(setError);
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
        <Link to="/" className="plain center-block" aria-label={tr("Human, home")}><Brand size={44} /></Link>
        <div className="auth-card glass-card stack center">
          {error ? (
            <>
              <h1 className="auth-title">{error.status === 404 ? tr("This invite has ended") : tr("Couldn't open the invite")}</h1>
              <p className="muted">{error.message}</p>
              <Link className="btn primary" to={user ? "/" : "/signup"}>{user ? tr("Back to Human") : tr("Join anyway")}</Link>
            </>
          ) : !from ? (
            <p className="muted" aria-busy="true">{tr("Opening your invite…")}</p>
          ) : (
            <>
              <span className="center-block"><Avatar user={from} size={96} /></span>
              <h1 className="auth-title">{user?.id === from.id ? tr("This is your invite link") : tr("{name} invited you to Human", { name })}</h1>
              {user?.id === from.id ? (
                <>
                  <p className="muted">{tr("Send it to a friend so they can join and find you.")}</p>
                  <Link className="btn primary" to="/">{tr("Back to Human")}</Link>
                </>
              ) : user ? (
                <button className="btn primary" disabled={busy} onClick={follow}>{tr("Follow {name}", { name: from.username })}</button>
              ) : (
                <>
                  <p className="muted">{invite.mutual
                    ? tr("A place for photos, videos and words made by people, with no AI and no algorithm. Join and you'll follow each other straight away.")
                    : from.is_private
                      ? tr("A place for photos, videos and words made by people, with no AI and no algorithm. Join and we'll ask {name} if you can follow them.", { name })
                      : tr("A place for photos, videos and words made by people, with no AI and no algorithm. Join and you'll follow {name} straight away.", { name })}</p>
                  <button className="btn primary" onClick={join}>{tr("Create an account")}</button>
                  <Link className="btn" to={`/${from.username}`}>{tr("See their profile first")}</Link>
                </>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  );
}
