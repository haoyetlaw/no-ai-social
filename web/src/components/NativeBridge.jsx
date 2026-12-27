import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { clearNotificationsFor, enablePush, isNative, startNative } from "../lib/native";
import { tell } from "./Dialogs";

/** Hooks the Android app into the page: back button, notification taps, push and browser sign-in. */
export default function NativeBridge() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { user, signIn } = useAuth();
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
      onSignInError: (message) => tell("Couldn't sign you in", message),
    });
  }, []);

  useEffect(() => {
    if (isNative && userId) clearNotificationsFor(pathname);
  }, [pathname, userId]);

  useEffect(() => {
    if (isNative && userId) enablePush();
  }, [userId]);

  return null;
}
