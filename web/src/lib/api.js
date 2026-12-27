// The sign-in itself is in a cookie that scripts can't read (api/src/web_session.rs). All we
// keep here is a note that there is one, so the app knows whether to ask who you are.
import { language, tr, trServer } from "./tr";
const SIGNED_IN = "signed-in";
/** Where the app kept the sign-in before it used a cookie. */
const OLD_TOKEN = "token";

export const hasSession = () => localStorage.getItem(SIGNED_IN) === "1" || !!localStorage.getItem(OLD_TOKEN);
export function setSession(on) {
  localStorage.removeItem(OLD_TOKEN);
  if (on) localStorage.setItem(SIGNED_IN, "1");
  else localStorage.removeItem(SIGNED_IN);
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

export async function api(path, { method = "GET", body, form, signal, keepalive, headers: extra } = {}) {
  const headers = { ...WEB_HEADERS, ...extra };
  const signedIn = hasSession();
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  // Once you're logged out here, an old cookie mustn't make the server think otherwise.
  const credentials = signedIn || path.startsWith("/auth/") ? "same-origin" : "omit";
  let res, data;
  const unreachable = (e) => (e.name === "AbortError" ? e : new ApiError(tr("Can't reach the server. Check your connection"), 0));
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`/api${path}`, { method, headers, body: payload, signal, keepalive, credentials });
    } catch (e) {
      throw unreachable(e);
    }
    try {
      const text = await res.text();
      data = text ? JSON.parse(text) : {};
    } catch (e) {
      // An answer that broke off halfway is no answer: pages would take it for an empty one.
      if (res.ok) throw unreachable(e);
      data = {};
    }
    // The web server turned it away for coming in a burst (the API's own limits explain
    // themselves). It never reached the API, so asking again can't do anything twice, and the
    // limit passes within a second or two.
    const burst = res.status === 429 && !data.error;
    if (!burst || attempt === 3) break;
    await new Promise((r) => setTimeout(r, attempt * 800 + Math.random() * 400));
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  }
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
