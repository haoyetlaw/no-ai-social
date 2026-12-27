import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { clearNotificationsFor, enablePush, isNative, startNative } from "../lib/native";
import { listenForShares, useShared } from "../lib/phone";
import { tell } from "./Dialogs";
import PhoneCalls from "./PhoneCalls";
import { toast } from "../lib/toast";
import { tr } from "../lib/tr";

/** Hooks the Android app into the page: back button, notification taps, push and browser sign-in. */
export default function NativeBridge() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { user, loading, signIn } = useAuth();
  const shared = useShared();
  const userId = user?.id;

  // The app's listeners are set up once, so they reach the current versions through a ref.
  const now = useRef({});
  now.current = { navigate, signIn };

  useEffect(() => {
    if (!isNative) return;
    startNative({
      navigate: (to) => now.current.navigate(to),
      onSignIn: (res) => {
        now.current.signIn(res);
        // The person may have wandered off the login page; it knows where to go next.
        now.current.navigate("/login", { replace: true });
      },
      onSignInError: (message) => tell(tr("Couldn't sign you in"), message),
    });
    listenForShares((message) => tell(tr("Couldn't open what you shared"), message));
  }, []);

  useEffect(() => {
    if (isNative && userId) clearNotificationsFor(pathname);
  }, [pathname, userId]);

  useEffect(() => {
    if (isNative && userId) enablePush();
  }, [userId]);

  // Kept until they're signed in; then the new-post screen opens with it (Layout).
  const signInFirst = !!shared && !loading && !userId;
  useEffect(() => {
    if (!signInFirst) return;
    now.current.navigate("/login");
    toast(tr("Log in to post what you shared"));
  }, [signInFirst]);

  return isNative && userId ? <PhoneCalls navigate={(to) => now.current.navigate(to)} /> : null;
}
