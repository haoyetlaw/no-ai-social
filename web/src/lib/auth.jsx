import { createContext, startTransition, useCallback, useContext, useEffect, useState } from "react";
import { sayGoodbye } from "./goodbye";
import { api, hasSession, moveOldSession, setSession } from "./api";
import { forgetEverything } from "./cache";
import { accountMatched, matchAccount, showLanguage } from "./tr";
import { keepMe, lastMe } from "./lastFeed";

/** Shows the app in the language of whoever signed in, and tells the server when it doesn't know it. */
async function inTheirLanguage(me) {
  const news = matchAccount(me);
  if (!news) {
    showLanguage();
    return me;
  }
  try {
    const now = await api("/me", { method: "PATCH", body: news });
    accountMatched();
    return now;
  } catch {
    return me; // next time
  }
}

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  // Whoever was here last, until the server says who it is, so the app opens without waiting.
  const [user, setUser] = useState(lastMe);
  const [loading, setLoading] = useState(() => hasSession() && !user);
  // True from creating an account until the welcome steps (pages/Welcome) are done or skipped.
  const [justJoined, setJustJoined] = useState(false);

  const refresh = useCallback(async () => {
    if (!hasSession()) return setUser(null);
    try {
      await moveOldSession();
      setUser(await inTheirLanguage(await api("/me")));
    } catch (e) {
      const out = e.status === 401 || e.status === 403;
      if (out) {
        forgetEverything();
        setSession(false);
      }
      // Without a connection, the app stays as it was left.
      setUser((u) => (out ? null : u));
    }
  }, []);
  useEffect(() => {
    if (user) keepMe(user);
  }, [user]);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  const signIn = (res) => {
    forgetEverything();
    setSession(true);
    setJustJoined(!!res.is_new);
    setUser(res.user);
    inTheirLanguage(res.user).then((me) => me !== res.user && setUser(me));
  };
  const settledIn = () => setJustJoined(false);
  /** `leave` goes to a page for visitors, so the next person to log in doesn't land where this one was. */
  const signOut = async (everywhere = false, leave) => {
    await sayGoodbye();
    try {
      await api(everywhere ? "/auth/logout-all" : "/auth/logout", { method: "POST" });
    } catch {
      // Already logged out on the server: nothing to do.
    }
    forgetEverything();
    setSession(false);
    startTransition(() => {
      leave?.();
      setUser(null);
    });
  };

  // Any request that finds the session gone (logged out elsewhere, banned) signs the app out.
  useEffect(() => {
    const onExpired = () => {
      forgetEverything();
      setSession(false);
      setUser(null);
    };
    window.addEventListener("session-expired", onExpired);
    return () => window.removeEventListener("session-expired", onExpired);
  }, []);

  return (
    <AuthContext.Provider value={{ user, setUser, loading, signIn, signOut, refresh, justJoined, settledIn }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
