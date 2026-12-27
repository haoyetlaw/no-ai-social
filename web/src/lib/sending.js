import { ApiError, WEB_HEADERS, hasSession } from "./api";
import { tr, trServer } from "./tr";

/** Connection trouble or a busy server is worth another try; a refused file is not. */
export const retryable = (e) => e instanceof ApiError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500);

export const cancelled = () => new DOMException("Upload cancelled", "AbortError");

/** Waits `ms`. With `online`, no longer than it takes for the connection to come back. */
export const sleep = (ms, signal, { online = false } = {}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const over = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", stop);
      window.removeEventListener("online", done);
    };
    const done = () => {
      over();
      resolve();
    };
    const stop = () => {
      over();
      reject(cancelled());
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", stop);
    if (online) window.addEventListener("online", done);
  });

/** Sends a form or a blob once. Unlike fetch, it can tell how much has been sent: onBytes(loaded, total). */
export function send(path, body, { signal, onBytes } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api${path}`);
    for (const [k, v] of Object.entries(WEB_HEADERS)) xhr.setRequestHeader(k, v);
    if (body instanceof Blob) xhr.setRequestHeader("Content-Type", "application/octet-stream");
    if (onBytes) xhr.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded, e.total);
    const stop = () => xhr.abort();
    xhr.onloadend = () => signal?.removeEventListener("abort", stop);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON (a proxy error page) */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      if (xhr.status === 401 && hasSession()) window.dispatchEvent(new Event("session-expired"));
      const message = trServer(data.error) || (xhr.status === 413 ? tr("That file is too large") : xhr.status === 429 ? tr("Too many uploads. Wait a moment and try again") : tr("Upload failed"));
      reject(new ApiError(message, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError(tr("Upload failed. Check your connection"), 0));
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => reject(cancelled());
    signal?.addEventListener("abort", stop);
    xhr.send(body);
  });
}
