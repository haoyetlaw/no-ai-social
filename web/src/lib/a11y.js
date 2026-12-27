// What makes the app work with a keyboard, a screen reader, larger text, stronger contrast and
// less motion. The choices live on this device, and start from what the phone or computer says.

const KEY = "human:access";
const START = { text: "normal", contrast: false, still: false, autoplay: true, shortcuts: true, subtitles: true };

const wantsContrast = window.matchMedia("(prefers-contrast: more)");
const wantsStill = window.matchMedia("(prefers-reduced-motion: reduce)");

let chosen = START;
try {
  chosen = { ...START, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
} catch {
  /* private mode, or something odd was saved */
}

export const access = () => chosen;

const watching = new Set();
/** Calls `fn` whenever a choice changes. Gives back a function that stops it. */
export function onAccess(fn) {
  watching.add(fn);
  return () => watching.delete(fn);
}

/** What the device itself asks for. Those settings stay on whatever is chosen here. */
export const deviceWants = () => ({ contrast: wantsContrast.matches, still: wantsStill.matches });

export function setAccess(patch) {
  chosen = { ...chosen, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(chosen));
  } catch {
    /* it still counts until the page closes */
  }
  apply();
  watching.forEach((fn) => fn());
}

/** The stylesheets look at these (styles/access.css). */
function apply() {
  const { dataset } = document.documentElement;
  const put = (name, value) => (value ? (dataset[name] = value) : delete dataset[name]);
  put("text", chosen.text !== "normal" && chosen.text);
  put("contrast", (chosen.contrast || wantsContrast.matches) && "more");
  put("motion", (chosen.still || wantsStill.matches) && "less");
}

/** Fewer things should move: no sliding, no gliding from place to place. */
export const still = () => chosen.still || wantsStill.matches;

/** Videos in a feed and stories may start and move on by themselves. */
export const playsItself = () => chosen.autoplay && !still();

/** For scrollTo and scrollIntoView. */
export const glide = () => (still() ? "instant" : "smooth");

/* ---------- saying things to screen readers ---------- */

const regions = {};
function region(how) {
  if (!regions[how]) {
    const el = document.createElement("div");
    el.className = "sr-only";
    el.setAttribute("aria-live", how);
    document.body.append(el);
    regions[how] = el;
  }
  return regions[how];
}

/**
 * Has a screen reader say something that others see happen. `now` interrupts, for things that
 * can't wait, like a call coming in. Several in a row are all said.
 */
export function announce(text, { now = false } = {}) {
  if (!text) return;
  const line = document.createElement("p");
  line.textContent = text;
  region(now ? "assertive" : "polite").append(line);
  setTimeout(() => line.remove(), 5000);
}

/* ---------- keyboard ---------- */

let keys = false;

/** Whether the last thing used was the keyboard, not a mouse or a finger. */
export const byKeyboard = () => keys;

// Tabs lie in a row, so up and down still scroll the page.
const STEP = { tab: { ArrowRight: 1, ArrowLeft: -1 }, radio: { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } };

/** Arrow keys move through any row of tabs or round choices, as they do in other apps. */
function moveInRow(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const at = e.target.closest?.('button[role="tab"], button[role="radio"]');
  const role = at?.getAttribute("role");
  const row = at?.closest(role === "tab" ? '[role="tablist"]' : '[role="radiogroup"]');
  if (!row) return;
  const all = [...row.querySelectorAll(`[role="${role}"]:not([disabled])`)];
  const step = STEP[role][e.key];
  const to = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : step && (all.indexOf(at) + step + all.length) % all.length;
  if (to === undefined || !all[to]) return;
  e.preventDefault();
  all[to].focus();
  all[to].click();
}

/**
 * A button that turns itself off while it saves loses the keyboard, and doesn't get it back when
 * it's on again. This gives it back, unless the person went somewhere else meanwhile.
 */
function keepPlace() {
  let last = null;
  document.addEventListener("focusin", (e) => (last = e.target));
  new MutationObserver((changes) => {
    const at = document.activeElement;
    if (!keys || !last || last.disabled || (at && at !== document.body)) return;
    if (changes.some((c) => c.target === last)) last.focus({ preventScroll: true });
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["disabled"] });
}

export function setUpAccess() {
  apply();
  wantsContrast.addEventListener("change", apply);
  wantsStill.addEventListener("change", apply);
  // Made early: a region that arrives together with its words is often not read.
  region("polite");
  region("assertive");
  window.addEventListener("keydown", (e) => !["Shift", "Control", "Alt", "Meta"].includes(e.key) && (keys = true), true);
  window.addEventListener("pointerdown", () => (keys = false), true);
  document.addEventListener("keydown", moveInRow);
  keepPlace();
}
