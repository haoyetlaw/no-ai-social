// The sign-in itself is in a cookie that scripts can't read (api/src/web_session.rs). All we
// keep here is a note that there is one, so the app knows whether to ask who you are.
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
export const WEB_HEADERS = { "X-Human-Web": "1" };

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function expired(status, path, method) {
  if (status !== 401 || path.startsWith("/auth/")) return;
  if (hasSession()) window.dispatchEvent(new Event("session-expired"));
  // A logged-out visitor tried to do something that needs an account.
  else if (method !== "GET") window.dispatchEvent(new CustomEvent("account-needed"));
}

export async function api(path, { method = "GET", body, form, signal, headers: extra } = {}) {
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
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, signal, credentials });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new ApiError("Can't reach the server. Check your connection", 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    expired(res.status, path, method);
    // Whichever way someone signs in, SecondStepHost asks for the code.
    if (data.second_step) window.dispatchEvent(new CustomEvent("second-step", { detail: data.second_step }));
    const message = res.status === 401 && !signedIn ? "Log in to do that" : data.error || "Something went wrong";
    throw new ApiError(message, res.status);
  }
  return data;
}

/** Moves a sign-in from before the cookie into it, so nobody has to log in again. */
export async function moveOldSession() {
  const token = localStorage.getItem(OLD_TOKEN);
  if (!token) return;
  await api("/auth/web-session", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  setSession(true);
}
