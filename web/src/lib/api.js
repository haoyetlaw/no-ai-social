const TOKEN_KEY = "token";

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function expired(status, path, method) {
  if (status !== 401 || path.startsWith("/auth/")) return;
  if (getToken()) window.dispatchEvent(new Event("session-expired"));
  // A logged-out visitor tried to do something that needs an account.
  else if (method !== "GET") window.dispatchEvent(new CustomEvent("account-needed"));
}

export async function api(path, { method = "GET", body, form, signal } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res, data;
  const unreachable = (e) => (e.name === "AbortError" ? e : new ApiError("Can't reach the server. Check your connection", 0));
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`/api${path}`, { method, headers, body: payload, signal });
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
    expired(res.status, path, method);
    const message = res.status === 401 && !token ? "Log in to do that" : data.error || (res.status === 429 ? "That was a lot at once. Try again in a moment" : "Something went wrong");
    throw new ApiError(message, res.status);
  }
  return data;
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
