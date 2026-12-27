import { createContext, startTransition, useCallback, useContext, useEffect, useState } from "react";
import { api, hasSession, moveOldSession, setSession } from "./api";
import { forgetEverything } from "./cache";

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(hasSession);
  // True right after creating an account, so the app can send new people to finish their profile.
  const [justJoined, setJustJoined] = useState(false);

  const refresh = useCallback(async () => {
    if (!hasSession()) return setUser(null);
    try {
      await moveOldSession();
      setUser(await api("/me"));
    } catch (e) {
      if (e.status === 401 || e.status === 403) setSession(false);
      setUser(null);
    }
  }, []);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
  }, [refresh]);

  const signIn = (res) => {
    forgetEverything();
    setSession(true);
    setJustJoined(!!res.is_new);
    setUser(res.user);
  };
  /** `leave` goes to a page for visitors, so the next person to log in doesn't land where this one was. */
  const signOut = async (everywhere = false, leave) => {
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
    <AuthContext.Provider value={{ user, setUser, loading, signIn, signOut, refresh, justJoined }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
