import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { announce } from "./a11y";
import { tr } from "./tr";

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
  "": SITE, search: tr("Search"), explore: tr("Explore"), reels: tr("Shorts"), activity: tr("Notifications"), messages: tr("Messages"),
  settings: tr("Settings"), admin: tr("Admin"), help: tr("Help"), support: tr("Support"), login: tr("Log in"), signup: tr("Create an account"), welcome: tr("Welcome"),
  "verify-email": tr("Confirm your email"), "reset-password": tr("Choose a new password"), unsubscribe: tr("Turn off email summaries"), invite: tr("An invite"), prompt: tr("Daily prompt"),
  privacy: tr("Privacy policy"), terms: tr("Terms of use"), p: tr("Post"), me: tr("Your numbers"), series: tr("Series"),
};

/**
 * A browser reads a new page out and starts at its top. Pages change here without the browser
 * knowing, so this says the new page's name, and brings the keyboard along when what it was on
 * went away with the old page.
 */
function useSayPage(pathname) {
  const first = useRef(pathname);
  useEffect(() => {
    if (first.current === pathname) return;
    first.current = null;
    // Long enough for most pages to have their own name by then.
    const t = setTimeout(() => {
      announce(document.title.replace(` · ${SITE}`, ""));
      const at = document.activeElement;
      if (!at || at === document.body) document.querySelector("main")?.focus({ preventScroll: true });
    }, 400);
    return () => clearTimeout(t);
  }, [pathname]);
}

/** The tab name for each part of the app. Profiles, posts and tags give a more exact one themselves. */
export function PageTitles() {
  const { pathname } = useLocation();
  useSayPage(pathname);
  useLayoutEffect(() => {
    const [, first, second] = pathname.split("/");
    const known = Object.hasOwn(TITLES, first) ? TITLES[first] : first === "tags" && second ? `#${second}` : first;
    document.title = known === SITE ? SITE : `${known} · ${SITE}`;
  }, [pathname]);
  return null;
}
