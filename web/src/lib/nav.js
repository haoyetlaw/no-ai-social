import { useCallback, useEffect, useLayoutEffect } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";

/**
 * Goes back a page inside the app. When this page was opened straight from a link there is no
 * page before it, so it goes Home instead of leaving the site.
 */
export function useGoBack() {
  const navigate = useNavigate();
  return useCallback(() => {
    if (window.history.state?.idx > 0) navigate(-1);
    else navigate("/", { replace: true });
  }, [navigate]);
}

/** New pages start at the top. Going back is left to the lists that remember their place. */
export function ScrollToTop() {
  const { pathname } = useLocation();
  const type = useNavigationType();
  useLayoutEffect(() => {
    if (type !== "POP") window.scrollTo(0, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  return null;
}

const SITE = "Human";

/** Names the browser tab, so tabs, history and screen readers say which page this is. */
export function useTitle(title) {
  useEffect(() => {
    if (title) document.title = `${title} · ${SITE}`;
  }, [title]);
}

const TITLES = {
  "": SITE, search: "Search", explore: "Explore", reels: "Shorts", activity: "Notifications", messages: "Messages",
  settings: "Settings", admin: "Admin", help: "Help", support: "Support", login: "Log in", signup: "Create an account", welcome: "Welcome",
  "verify-email": "Confirm your email", "reset-password": "Choose a new password", unsubscribe: "Turn off email summaries", invite: "An invite", prompt: "Daily prompt",
  privacy: "Privacy policy", terms: "Terms of use", p: "Post",
};

/** The tab name for each part of the app. Profiles, posts and tags give a more exact one themselves. */
export function PageTitles() {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    const [, first, second] = pathname.split("/");
    const known = Object.hasOwn(TITLES, first) ? TITLES[first] : first === "tags" && second ? `#${second}` : first;
    document.title = known === SITE ? SITE : `${known} · ${SITE}`;
  }, [pathname]);
  return null;
}
