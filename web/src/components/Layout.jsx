import { useCallback, useEffect, useRef, useState } from "react";
import { VerifyBanner } from "../pages/EmailPages";
import { DecisionBanner } from "../pages/Decisions";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { api, conversations } from "../lib/api";
import { useAuth } from "../lib/auth";
import { glide } from "../lib/a11y";
import { nextSound, useWhen } from "../lib/hooks";
import { live } from "../lib/live";
import { deviceZone, showDeviceNotification } from "../lib/notifications";
import { isTeam } from "../lib/moderation";
import Avatar from "./Avatar";
import CreateWindow from "./CreateWindow";
import Icon from "./Icon";
import { toast } from "../lib/toast";
import Brand from "./Brand";
import CalmTime from "./CalmTime";
import { PhoneHint, PullToRefresh } from "./Phone";
import { isInstalled } from "../lib/device";
import { setBadge } from "../lib/webPush";
import { whenQuiet } from "../lib/data";
import { lazyPart } from "../lib/lazyPage";
import { useGoBack } from "../lib/nav";
import { rememberReturnPath } from "../lib/join";
import UnfinishedPost from "./UnfinishedPost";
import UpdateNotice from "./UpdateNotice";
import { clearShared, useShared } from "../lib/phone";
import { startCalls } from "../lib/calls";
import { startGroupCalls } from "../lib/groupCalls";
import { myDevice } from "../lib/e2ee";
import { tr } from "../lib/tr";

const CallScreen = lazyPart(() => import("./CallScreen"));
const GroupCallScreen = lazyPart(() => import("./GroupCallScreen"));
const LinkPrompt = lazyPart(() => import("./LinkDevice").then((m) => ({ default: m.LinkPrompt })));

export default function Layout() {
  const { user } = useAuth();
  if (!user) return <GuestLayout />;
  return <MemberLayout user={user} />;
}

/** The frame for logged-out visitors: browse links, and a way to log in or join. */
function GuestLayout() {
  const location = useLocation();
  const wideContent = location.pathname.startsWith("/reels");
  const items = [
    { to: "/", label: tr("Home"), icon: "home", end: true, cls: "nav-home" },
    { to: "/search", label: tr("Search"), icon: "search", desktopOnly: true },
    { to: "/explore", label: tr("Explore"), icon: "explore", cls: "nav-explore" },
    { to: "/reels", label: tr("Shorts"), icon: "reels", cls: "nav-reels" },
  ];
  const remember = () => rememberReturnPath(location.pathname + location.search);
  return (
    <div className="shell guest">
      <SkipLink />
      <header className="topbar glass" aria-label={tr("Top bar")}>
        <Brand size={26} />
        <span className="grow" />
        <Link to="/login" className="btn small" onClick={remember}>{tr("Log in")}</Link>
        <Link to="/signup" className="btn primary small" onClick={remember}>{tr("Sign up")}</Link>
      </header>
      <nav className="sidebar glass" aria-label={tr("Main")}>
        <div className="sidebar-brand"><Brand size={30} /></div>
        {items.map((i) => (
          <NavLink key={i.to} to={i.to} end={i.end} aria-label={i.label} className={["nav-item", i.cls, i.desktopOnly && "hide-mobile"].filter(Boolean).join(" ")}>
            {({ isActive }) => (
              <>
                <span className="nav-icon"><Icon name={i.icon} filled={isActive} /></span>
                <span className="nav-label">{i.label}</span>
              </>
            )}
          </NavLink>
        ))}
        <NavLink to="/login" className="nav-item nav-profile" aria-label={tr("Log in")} onClick={remember}>
          <span className="nav-icon"><Icon name="user" /></span>
          <span className="nav-label">{tr("Log in")}</span>
        </NavLink>
        <span className="grow hide-mobile" />
        <NavLink to="/help" className="nav-item hide-mobile" aria-label={tr("Help")}>
          <span className="nav-icon"><Icon name="help" /></span>
          <span className="nav-label">{tr("Help")}</span>
        </NavLink>
        <div className="guest-join hide-mobile">
          <p className="small">{tr("New here? Join to like, comment, follow and post.")}</p>
          <Link to="/signup" className="btn primary wide" onClick={remember}>{tr("Create an account")}</Link>
        </div>
      </nav>
      <main id="content" tabIndex={-1} className={wideContent ? "content wide fit" : "content"}>
        <Announcement />
        <div key={location.pathname.split("/")[1]} className="page-enter">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

/** The first thing Tab reaches: past the menu, straight to the page. */
function SkipLink() {
  const skip = (e) => {
    e.preventDefault(); // the address stays as it is
    document.getElementById("content")?.focus();
  };
  return <a className="skip-link" href="#content" onClick={skip}>{tr("Skip to content")}</a>;
}

/** What a screen reader calls a link with a number on it. */
const withNew = (label, n) => (n > 0 ? tr("{label}, {n} new", { label, n }) : label);

function MemberLayout({ user }) {
  const { setUser } = useAuth();
  const location = useLocation();
  // A ref, so following a device notification doesn't restart the live connection.
  const nav = useNavigate();
  const navigate = useRef(nav);
  useEffect(() => {
    navigate.current = nav;
  }, [nav]);
  const [creating, setCreating] = useState(false);
  // What another app shared to Human opens the new-post screen, once no other dialog is in the way.
  const shared = useShared();
  const [posting, setPosting] = useState(null);
  useEffect(() => {
    if (!shared) return;
    const take = () => {
      if (document.querySelector(".creator")) return false;
      setPosting(shared);
      clearShared();
      return true;
    };
    if (take()) return;
    toast(tr("Finish or close this post to use what you shared"));
    const t = setInterval(() => take() && clearInterval(t), 500);
    return () => clearInterval(t);
  }, [shared]);
  const [unread, setUnread] = useState(0);
  const [alerts, setAlerts] = useState(0);
  const [soundBack, setSoundBack] = useState(null); // when the next muted chat isn't any more

  // Lets a page open the Create window: window.dispatchEvent(new CustomEvent("create-post", { detail: "photo" })).
  useEffect(() => {
    const open = (e) => setCreating(e.detail || true);
    window.addEventListener("create-post", open);
    return () => window.removeEventListener("create-post", open);
  }, []);

  const loadUnread = useCallback(
    () => conversations().then((cs) => { setSoundBack(nextSound(cs)); setUnread(cs.filter((c) => (c.unread_count > 0 || c.marked_unread) && !c.muted).length); }).catch(() => {}),
    []
  );
  useWhen(soundBack, loadUnread); // that chat counts again
  const loadAlerts = useCallback(() => api("/notifications/unread").then((r) => setAlerts(r.count)).catch(() => {}), []);
  // Everything here that listens for calls restarts when `user` changes, so it only does when there's news.
  const loadDecisions = useCallback(
    () =>
      api("/me")
        .then((now) => setUser((u) => (u && (u.new_decisions !== now.new_decisions || u.suspended_until !== now.suspended_until) ? { ...u, new_decisions: now.new_decisions, suspended_until: now.suspended_until } : u)))
        .catch(() => {}),
    [setUser]
  );
  useEffect(() => setBadge(unread + alerts), [unread, alerts]);
  // Opening a post, such as from a notification, is seeing what's new about it.
  const openPost = location.pathname.match(/^\/p\/([\w-]+)/)?.[1];
  useEffect(() => {
    if (!openPost || !alerts) return;
    const seen = () => !document.hidden && api("/notifications/read", { method: "POST", body: { post: openPost } }).then(loadAlerts).catch(() => {});
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [openPost, alerts, loadAlerts]);
  // Quiet hours go by the clock where the person is.
  const { quiet_from: from, quiet_to: to, quiet_zone: zone } = user;
  useEffect(() => {
    const here = deviceZone();
    if (!zone || !here || zone === here) return;
    api("/me", { method: "PATCH", body: { quiet_hours: { on: true, from, to, zone: here } } })
      .then((me) => setUser((u) => u && { ...u, quiet_zone: me.quiet_zone }))
      .catch(() => {});
  }, [from, to, zone, setUser]);
  useEffect(() => startCalls(user), [user]);
  useEffect(() => startGroupCalls(user), [user]);
  useEffect(() => {
    // Sets up this browser's encryption key in the background, so the first chat is quick.
    const device = whenQuiet(() => myDevice(user));
    // So the first tap on Create opens it at once.
    const create = whenQuiet(CreateWindow.preload, 3000);
    return () => {
      device();
      create();
    };
  }, [user]);
  useEffect(() => {
    live.start();
    loadUnread();
    loadAlerts();
    let soon = null;
    const off = live.on((ev) => {
      // A busy chat sends many events at once: count again once for all of them.
      if (["message", "read", "unsend", "restore", "prefs", "cleared", "reconnected"].includes(ev.type)) soon ||= setTimeout(() => { soon = null; loadUnread(); }, 250);
      if (ev.type === "reconnected") loadAlerts();
      // A moderator's decision shows across the top.
      if (["decision", "reconnected"].includes(ev.type)) loadDecisions();
      if (ev.type === "notification") {
        loadAlerts();
        showDeviceNotification(ev, (to) => navigate.current(to));
      }
    });
    const cleared = () => setAlerts(0);
    window.addEventListener("notifications-read", cleared);
    return () => {
      off();
      clearTimeout(soon);
      window.removeEventListener("notifications-read", cleared);
      live.stop();
    };
  }, [loadUnread, loadAlerts, loadDecisions]);

  const items = [
    { to: "/", label: tr("Home"), icon: "home", end: true, cls: "nav-home" },
    { to: "/search", label: tr("Search"), icon: "search", desktopOnly: true },
    { to: "/explore", label: tr("Explore"), icon: "explore", cls: "nav-explore" },
    { to: "/reels", label: tr("Shorts"), icon: "reels", cls: "nav-reels" },
    { to: "/messages", label: tr("Messages"), icon: "messages", badge: unread, cls: "nav-messages" },
    { to: "/activity", label: tr("Notifications"), icon: "heart", badge: alerts, desktopOnly: true },
  ];
  // Tapping the tab you're on goes back to its top; at the top of Home, it looks for new posts.
  const onTab = (e, to) => {
    if (location.pathname !== to || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (window.scrollY > 10) {
      e.preventDefault();
      window.scrollTo({ top: 0, behavior: glide() });
    } else if (to === "/") {
      e.preventDefault();
      window.dispatchEvent(new Event("home-again"));
    }
  };
  const wideContent = location.pathname.startsWith("/messages") || location.pathname.startsWith("/reels");
  const isAdmin = isTeam(user);

  return (
    <div className="shell">
      <SkipLink />
      <header className="topbar glass" aria-label={tr("Top bar")}>
        <BackButton />
        <Brand size={26} />
        <span className="grow" />
        <NavLink to="/activity" className="icon-btn plain topbar-alerts" aria-label={withNew(tr("Notifications"), alerts)}>
          {({ isActive }) => (
            <>
              <Icon name="heart" filled={isActive} />
              {alerts > 0 && <span className="nav-badge">{alerts > 99 ? "99+" : alerts}</span>}
            </>
          )}
        </NavLink>
        <NavLink to="/messages" className="icon-btn plain" aria-label={withNew(tr("Messages"), unread)}>
          {({ isActive }) => (
            <>
              <Icon name="messages" filled={isActive} />
              {unread > 0 && <span className="nav-badge">{unread > 99 ? "99+" : unread}</span>}
            </>
          )}
        </NavLink>
        {isAdmin && (
          <NavLink to="/admin" className="icon-btn plain" aria-label={tr("Admin dashboard")}>
            <Icon name="admin" />
          </NavLink>
        )}
        <NavLink to="/settings" className="icon-btn plain" aria-label={tr("Settings")}>
          <Icon name="settings" />
        </NavLink>
      </header>
      <nav className="sidebar glass" aria-label={tr("Main")}>
        <div className="sidebar-brand"><Brand size={30} /></div>
        {items.map((i) => (
          <NavLink key={i.to} to={i.to} onClick={(e) => onTab(e, i.to)} end={i.end} aria-label={withNew(i.label, i.badge)} className={["nav-item", i.cls, i.desktopOnly && "hide-mobile"].filter(Boolean).join(" ")}>
            {({ isActive }) => (
              <>
                <span className="nav-icon">
                  <Icon name={i.icon} filled={isActive} />
                  {i.badge > 0 && <span className="nav-badge">{i.badge > 99 ? "99+" : i.badge}</span>}
                </span>
                <span className="nav-label">{i.label}</span>
              </>
            )}
          </NavLink>
        ))}
        <button className="nav-item nav-create" onClick={() => setCreating(true)} aria-label={tr("Create")}>
          <span className="nav-icon"><Icon name="create" className="hide-mobile" /><Icon name="plus" stroke={2.4} className="only-mobile" /></span>
          <span className="nav-label">{tr("Create")}</span>
        </button>
        <NavLink to={`/${user.username}`} className="nav-item nav-profile" aria-label={tr("Profile")}>
          <span className="nav-icon"><Avatar user={user} size={26} /></span>
          <span className="nav-label">{tr("Profile")}</span>
        </NavLink>
        <span className="grow hide-mobile" />
        {isAdmin && (
          <NavLink to="/admin" className="nav-item hide-mobile" aria-label={tr("Admin")}>
            <span className="nav-icon"><Icon name="admin" /></span>
            <span className="nav-label">{tr("Admin")}</span>
          </NavLink>
        )}
        <NavLink to="/help" aria-label={tr("Help and support")} className={({ isActive }) => (isActive || location.pathname.startsWith("/support") ? "nav-item hide-mobile active" : "nav-item hide-mobile")}>
          <span className="nav-icon"><Icon name="help" /></span>
          <span className="nav-label">{tr("Help")}</span>
        </NavLink>
        <NavLink to="/settings" className="nav-item hide-mobile" aria-label={tr("Settings")}>
          <span className="nav-icon"><Icon name="settings" /></span>
          <span className="nav-label">{tr("Settings")}</span>
        </NavLink>
      </nav>
      <main id="content" tabIndex={-1} className={wideContent ? "content wide fit" : "content"}>
        <Announcement />
        <UpdateNotice />
        <UnfinishedPost />
        <DecisionBanner />
        {location.pathname === "/" && <VerifyBanner />}
        <PhoneHint />
        <div key={location.pathname.split("/")[1]} className="page-enter">
          <Outlet />
        </div>
      </main>
      {creating && <CreateWindow initialType={creating === true ? undefined : creating} onClose={() => setCreating(false)} />}
      {posting && <CreateWindow initialType={posting.files.length ? "photo" : "text"} shared={posting} onClose={() => setPosting(null)} />}
      <PullToRefresh />
      <CalmTime />
      <CallScreen />
      <GroupCallScreen />
      <LinkPrompt user={user} />
    </div>
  );
}

/** Opened from the Home Screen there's no browser around the app, so pages need their own way back. */
function BackButton() {
  const { pathname } = useLocation();
  const { user } = useAuth();
  const back = useGoBack();
  const tabs = ["/", "/explore", "/reels", `/${user.username}`];
  if (!isInstalled || tabs.includes(pathname) || pathname.startsWith("/messages/")) return null;
  return <button type="button" className="icon-btn plain topbar-back" onClick={back} aria-label={tr("Back")}><Icon name="back" /></button>;
}

/** The admin's site-wide announcement, if there is one. Dismissed per message. */
function Announcement() {
  const [text, setText] = useState("");
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const load = () => api("/site").then((r) => {
      setText(r.announcement || "");
      setHidden(sessionStorage.getItem("announce-hidden") === r.announcement);
    }).catch(() => {});
    load();
    window.addEventListener("site-changed", load);
    return () => window.removeEventListener("site-changed", load);
  }, []);
  if (!text || hidden) return null;
  return (
    <div className="announce-bar" role="status">
      {text}
      <button aria-label={tr("Dismiss")} onClick={() => { sessionStorage.setItem("announce-hidden", text); setHidden(true); }}>×</button>
    </div>
  );
}
