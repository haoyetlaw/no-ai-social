// The sign-in itself is in a cookie that scripts can't read (api/src/web_session.rs). All we
// keep here is a note that there is one, so the app knows whether to ask who you are.
import { language, tr, trServer } from "./tr";
const SIGNED_IN = "signed-in";
/** Where the app kept the sign-in before it used a cookie. */
const OLD_TOKEN = "token";
/** Set from logging out until the server knows: "one" for this device, "all" for every device. */
const LEAVING = "signing-out";

export const hasSession = () => localStorage.getItem(SIGNED_IN) === "1" || !!localStorage.getItem(OLD_TOKEN);
export function setSession(on) {
  localStorage.removeItem(OLD_TOKEN);
  if (on) {
    localStorage.setItem(SIGNED_IN, "1");
    localStorage.removeItem(LEAVING);
  } else localStorage.removeItem(SIGNED_IN);
  unheard.clear(); // it has the words of whoever was here
}

/** Goes with every request. The server ignores the cookie without it, so other sites can't use it. */
// The language is for emails to people whose account doesn't have one yet.
export const WEB_HEADERS = { "X-Human-Web": "1", "Accept-Language": language };

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function expired(status, path, method, signedIn) {
  if (status !== 401 || path.startsWith("/auth/")) return;
  // Asked while signed in: that's over, also when another answer has said so already.
  if (signedIn) return hasSession() && window.dispatchEvent(new Event("session-expired"));
  // A logged-out visitor tried to do something that needs an account.
  if (method !== "GET") window.dispatchEvent(new CustomEvent("account-needed"));
}

// Follow buttons are all over the app. Home listens for this, to show who you just followed.
const FOLLOW = /^\/users\/[^/]+\/follow$/;

/** Questions are asked this often when the connection fails, and so are things sent with `once`. */
const TRIES = 3;
/** Phones can keep waiting for minutes on a connection that's gone. The server gives up after 60 seconds. */
const PATIENCE_MS = 65_000;
const pause = (ms, signal) =>
  new Promise((resolve, reject) => {
    const over = (end) => () => {
      clearTimeout(t);
      window.removeEventListener("online", go);
      signal?.removeEventListener("abort", halt);
      end();
    };
    const go = over(resolve);
    const halt = over(() => reject(new DOMException("Aborted", "AbortError")));
    const t = setTimeout(go, ms);
    window.addEventListener("online", go);
    signal?.addEventListener("abort", halt);
    if (signal?.aborted) halt();
  });

/** For `once`. Without https there's no randomUUID. */
export const newKey = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + x.toString(16).padStart(2, "0")).join("");
};
/** What was sent without hearing back → its key, so pressing Post again after an error doesn't post it twice. */
const unheard = new Map();

/** fetch, and reading the whole answer, but not forever. */
async function ask(url, options, signal) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  const t = setTimeout(stop, PATIENCE_MS);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    return [res, await res.text()];
  } catch (e) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    throw e.name === "AbortError" ? new TypeError("No answer") : e;
  } finally {
    clearTimeout(t);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * `once`: for things that must not happen twice, such as posting. When the answer gets lost, it's
 * asked for again and the server does it only once (api/src/once.rs). True, or a key of your own.
 */
export async function api(path, { method = "GET", body, form, signal, keepalive, once, headers: extra } = {}) {
  // Or the answer to logging out could arrive after the one to logging in, and take the new cookie away.
  if (path.startsWith("/auth/") && !path.startsWith("/auth/logout")) await tellSignedOut();
  const headers = { ...WEB_HEADERS, ...extra };
  const signedIn = hasSession();
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const same = once === true ? `${path} ${payload}` : null;
  const key = signedIn && once && (same ? unheard.get(same) || newKey() : once);
  if (key) headers["X-Request-Key"] = key;
  if (same && key) unheard.set(same, key);
  const again = method === "GET" || !!key;
  // Once you're logged out here, an old cookie mustn't make the server think otherwise.
  const credentials = signedIn || path.startsWith("/auth/") ? "same-origin" : "omit";
  let res, data;
  const unreachable = (e) => (e.name === "AbortError" ? e : new ApiError(tr("Can't reach the server. Check your connection"), 0));
  let lost = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const [answer, text] = await ask(`/api${path}`, { method, headers, body: payload, keepalive, credentials }, signal);
      res = answer;
      try {
        data = text ? JSON.parse(text) : {};
      } catch (e) {
        // An answer that broke off halfway is no answer: pages would take it for an empty one.
        if (res.ok) throw e;
        data = {};
      }
    } catch (e) {
      // A phone that knows it's offline says so right away. Lists load again once it's back.
      if (e.name === "AbortError" || !again || ++lost === TRIES || !navigator.onLine) throw unreachable(e);
      await pause(lost * 1000 + Math.random() * 500, signal);
      continue;
    }
    // The web server turned it away for coming in a burst (the API's own limits explain
    // themselves). It never reached the API, so asking again can't do anything twice, and the
    // limit passes within a second or two.
    const burst = res.status === 429 && !data.error;
    if (!burst || attempt === 3) break;
    await new Promise((r) => setTimeout(r, attempt * 800 + Math.random() * 400));
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  }
  if (same && res.status < 500) unheard.delete(same);
  if (!res.ok) {
    expired(res.status, path, method, signedIn);
    // Whichever way someone signs in, SecondStepHost asks for the code.
    if (data.second_step) window.dispatchEvent(new CustomEvent("second-step", { detail: data.second_step }));
    // A banned account signed in with the right password: they can read why and appeal.
    if (data.appeal) window.dispatchEvent(new CustomEvent("account-banned", { detail: data.appeal }));
    const message = res.status === 401 && !signedIn ? tr("Log in to do that") : trServer(data.error) || (res.status === 429 ? tr("That was a lot at once. Try again in a moment") : tr("Something went wrong"));
    throw new ApiError(message, res.status);
  }
  if (method === "POST" && data.follow_status === "accepted" && FOLLOW.test(path)) window.dispatchEvent(new Event("followed"));
  return data;
}

let telling = null;
/**
 * Ends the session on the server. The device is done with it already, so nobody waits for this, and
 * without a connection it's told later: when the app opens, is back online, or someone logs in.
 */
export function tellSignedOut(from) {
  if (from) localStorage.setItem(LEAVING, from);
  const what = localStorage.getItem(LEAVING);
  if (!what) return telling;
  const known = () => localStorage.removeItem(LEAVING);
  telling ||= api(what === "all" ? "/auth/logout-all" : "/auth/logout", { method: "POST", keepalive: true })
    // Refused means that the session was over already.
    .then(known, (e) => e.status === 401 && known())
    .finally(() => (telling = null));
  return telling;
}

/** Moves a sign-in from before the cookie into it, so nobody has to log in again. */
export async function moveOldSession() {
  const token = localStorage.getItem(OLD_TOKEN);
  if (!token) return;
  await api("/auth/web-session", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  setSession(true);
}

let list = null;
/**
 * Your chats. The unread badge and the Messages page both refresh on the same live event;
 * calls from the same moment share one answer.
 */
export function conversations() {
  if (list) return list;
  list = api("/conversations");
  setTimeout(() => (list = null), 30);
  return list;
}
