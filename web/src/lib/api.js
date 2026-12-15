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
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, signal });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new ApiError("Can't reach the server. Check your connection", 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    expired(res.status, path, method);
    const message = res.status === 401 && !token ? "Log in to do that" : data.error || "Something went wrong";
    throw new ApiError(message, res.status);
  }
  return data;
}
