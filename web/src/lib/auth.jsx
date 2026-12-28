import { createContext, startTransition, useCallback, useContext, useEffect, useState } from "react";
import { sayGoodbye } from "./goodbye";
import { api, hasSession, moveOldSession, setSession, tellSignedOut } from "./api";
import { forgetEverything } from "./cache";
import { accountMatched, matchAccount, showLanguage } from "./tr";
import { keepMe, lastMe } from "./lastFeed";
import { sleep } from "./sending";
// Only some pages use drafts, but logging out on any page has to delete them.
import "./drafts";

/** Ending a call needs the server. On a bad connection, logging out doesn't wait longer than this. */
const GOODBYE_MS = 3000;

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
    await Promise.race([sayGoodbye(), sleep(GOODBYE_MS)]);
    forgetEverything();
    setSession(false);
    tellSignedOut(everywhere ? "all" : "one");
    startTransition(() => {
      leave?.();
      setUser(null);
    });
  };

  // Logged out while there was no connection: the server still has to hear it.
  useEffect(() => {
    const late = () => !hasSession() && tellSignedOut();
    late();
    window.addEventListener("online", late);
    return () => window.removeEventListener("online", late);
  }, []);

  // Someone logged out, or in as someone else, in another tab. This one must not go on showing what
  // it has, nor act as the new person. Starting over also empties the memory, and unlike
  // forgetEverything() it leaves alone what the new person has on this device by now.
  const myId = user?.id;
  useEffect(() => {
    if (!myId) return;
    const look = () => {
      if (hasSession() && (lastMe()?.id ?? myId) === myId) return;
      setUser(null);
      location.reload();
    };
    // A page the phone had put to sleep doesn't hear of changes, so it looks when it's back.
    const back = () => document.hidden || look();
    window.addEventListener("storage", look);
    window.addEventListener("pageshow", look);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("storage", look);
      window.removeEventListener("pageshow", look);
      document.removeEventListener("visibilitychange", back);
    };
  }, [myId]);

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
