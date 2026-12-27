import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { inAnotherApp, isApple, isInstalled } from "../lib/device";
import { isNative } from "../lib/native";
import { deviceState, setDevice } from "../lib/notifications";
import { clearSeen, setBadge, startPush } from "../lib/webPush";
import { tr } from "../lib/tr";
import Icon from "./Icon";
import Modal from "./Modal";

/** Notifications of the web app: signing up for them, following a tapped one, tidying up. */
export function WebNotifications() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { user } = useAuth();
  const userId = user?.id;
  const go = useRef(navigate);
  go.current = navigate;

  useEffect(() => {
    if (isNative || !("serviceWorker" in navigator)) return;
    const open = (e) => {
      if (e.data?.type === "open" && typeof e.data.path === "string" && /^\/(?!\/)/.test(e.data.path)) go.current(e.data.path);
    };
    navigator.serviceWorker.addEventListener("message", open);
    return () => navigator.serviceWorker.removeEventListener("message", open);
  }, []);

  // Every time, because the address can change and belongs to this sign-in.
  useEffect(() => {
    if (isNative || !userId) return;
    if (deviceState() === "on") startPush();
    return () => setBadge(0);
  }, [userId]);

  useEffect(() => {
    if (isNative || !userId) return;
    const clear = () => !document.hidden && clearSeen(pathname);
    clear();
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [pathname, userId]);

  return null;
}

/* ---------- putting Human on the Home Screen ---------- */

/** Safari's share button. */
const ShareGlyph = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={tr("Share")}>
    <path d="M12 15V3.5M8 7l4-3.5L16 7M7.5 10.5H6a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 6 20.5h12a1.5 1.5 0 0 0 1.5-1.5v-7a1.5 1.5 0 0 0-1.5-1.5h-1.5" />
  </svg>
);

/** How to install, step by step. Safari doesn't let a page do it for you. */
export function InstallSteps({ onClose }) {
  return (
    <Modal title={tr("Put Human on your Home Screen")} onClose={onClose}>
      <ol className="install-steps">
        {inAnotherApp && <li>{tr("Open <a>{host}</a> in <b>Safari</b>. The browser inside this app can't do it.", { host: window.location.host, a: (c) => <b>{c}</b>, b: (c) => <b>{c}</b> })}</li>}
        <li>{tr("Tap Share {icon}. If you don't see it, tap <a>•••</a> next to the address first.", { icon: <ShareGlyph />, a: (c) => <b>{c}</b> })}</li>
        <li>{tr("Choose <a>Add to Home Screen</a>. You may need to scroll down or tap <b>View More</b>.", { a: (c) => <b>{c}</b>, b: (c) => <b>{c}</b> })}</li>
        <li>{tr("If there's an <a>Open as Web App</a> switch, leave it on. Tap <b>Add</b>.", { a: (c) => <b>{c}</b>, b: (c) => <b>{c}</b> })}</li>
        <li>{tr("Open Human from its new icon and log in once more.")}</li>
      </ol>
      <p className="muted small">{tr("Your device treats the new icon as a new device. To read older encrypted messages there, use your recovery code, or open Human here again and approve it.")}</p>
    </Modal>
  );
}

const SNOOZE = 30 * 86400000;
const hidden = (key) => Date.now() - Number(localStorage.getItem(key) || 0) < SNOOZE;

/** How many separate times Human was opened in this browser. */
function visits() {
  let n = Number(localStorage.getItem("human.visits")) || 0;
  if (!sessionStorage.getItem("human.visit")) {
    sessionStorage.setItem("human.visit", "1");
    localStorage.setItem("human.visits", String(++n));
  }
  return n;
}

/**
 * One quiet card at the top of Home on iPhones and iPads. In Safari it offers to install, from the
 * second visit on; in the installed app it offers notifications, which Apple only allows there and
 * only after a tap.
 */
export function PhoneHint() {
  const { pathname } = useLocation();
  const [n] = useState(() => (isApple && !isNative ? visits() : 0));
  const [steps, setSteps] = useState(false);
  const [, refresh] = useState(0);
  if (!n || pathname !== "/") return null;
  const install = !isInstalled;
  const key = install ? "human.installHint" : "human.notifyHint";
  const wanted = install ? n > 1 : "Notification" in window && Notification.permission === "default";
  const show = wanted && !hidden(key);
  if (!show && !steps) return null;
  const dismiss = () => {
    localStorage.setItem(key, String(Date.now()));
    refresh((x) => x + 1);
  };
  const act = async () => {
    if (install) return setSteps(true);
    await setDevice(true);
    refresh((x) => x + 1);
  };
  return (
    <>
      {show && (
        <aside className="phone-hint" aria-label={install ? tr("Install Human") : tr("Notifications")}>
          <img src="/icons/icon-180.png" alt="" width="44" height="44" />
          <div className="grow">
            <div className="strong">{install ? tr("Use Human like an app") : tr("Know when someone writes")}</div>
            <div className="muted small">{install ? tr("Full screen, with its own icon and notifications.") : tr("Get messages, calls and activity, even when Human is closed.")}</div>
          </div>
          <button type="button" className="btn primary small" onClick={act}>{install ? tr("Show me how") : tr("Turn on")}</button>
          <button type="button" className="icon-btn plain" onClick={dismiss} aria-label={tr("Not now")}><Icon name="close" size={18} /></button>
        </aside>
      )}
      {steps && <InstallSteps onClose={() => setSteps(false)} />}
    </>
  );
}

/* ---------- gestures Safari has and the installed app doesn't ---------- */

const PULLABLE = /^\/($|explore\/?$|activity\/?$|tags\/)/;
const FAR_ENOUGH = 76;

/** Pull down at the top of a list to refresh. Only in the installed app: browsers do this themselves. */
export function PullToRefresh() {
  const { pathname } = useLocation();
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const active = isApple && isInstalled && PULLABLE.test(pathname);
  useEffect(() => {
    if (!active) return;
    let from = null;
    let far = 0;
    let timer;
    const start = (e) => {
      far = 0;
      const free = window.scrollY <= 0 && e.touches.length === 1 && !document.querySelector('[role="dialog"], [role="alertdialog"], .story-viewer');
      from = free ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const move = (e) => {
      if (!from) return;
      const down = e.touches[0].clientY - from.y;
      // Sideways is the row of stories, up is reading on.
      if (down < 0 || Math.abs(e.touches[0].clientX - from.x) > Math.max(20, down)) from = null;
      far = from ? Math.min(110, down * 0.5) : 0;
      setPull(far);
    };
    const end = () => {
      if (from && far >= FAR_ENOUGH) {
        setBusy(true);
        if (pathname === "/") window.dispatchEvent(new Event("home-again"));
        else window.location.reload();
        timer = setTimeout(() => setBusy(false), 900);
      }
      from = null;
      setPull(0);
    };
    const passive = { passive: true };
    window.addEventListener("touchstart", start, passive);
    window.addEventListener("touchmove", move, passive);
    window.addEventListener("touchend", end, passive);
    window.addEventListener("touchcancel", end, passive);
    return () => {
      clearTimeout(timer);
      setPull(0);
      setBusy(false);
      window.removeEventListener("touchstart", start);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", end);
      window.removeEventListener("touchcancel", end);
    };
  }, [active, pathname]);
  if (!busy && pull < 8) return null;
  const y = busy ? 56 : pull;
  return (
    <div className={busy ? "pull busy" : "pull"} style={{ transform: `translate(-50%, ${y}px) rotate(${y * 3}deg)`, opacity: Math.min(1, y / FAR_ENOUGH) }} role={busy ? "status" : undefined} aria-label={busy ? tr("Refreshing") : undefined}>
      <Icon name="refresh" size={20} />
    </div>
  );
}
