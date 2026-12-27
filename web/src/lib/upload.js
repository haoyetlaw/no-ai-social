import { ApiError, api, getToken } from "./api";
import { keepUploading } from "./phone";

/** What the server accepts. Checked here first so nobody waits for an upload that will be refused. */
export const LIMITS = {
  image: 20 * 1024 * 1024,
  video: 1024 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
};
const MAX_VIDEO_MS = 60 * 60 * 1000;
/** Photos bigger than this (on their long side, or in bytes) are shrunk in the browser first. */
const PHOTO_MAX_SIDE = 2048;
const PHOTO_SHRINK_BYTES = 1.5 * 1024 * 1024;
const RETRIES = 3;

export function formatBytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatLeft(s) {
  if (s < 10) return "a few seconds left";
  if (s < 60) return `${Math.round(s / 5) * 5} sec left`;
  if (s < 3600) return `about ${Math.round(s / 60)} min left`;
  return `about ${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`;
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}`;

/** The kind of file, by its type and then its name (some phones send no type). */
export function kindOf(file) {
  const t = (file.type || "").toLowerCase();
  for (const k of ["image", "video", "audio"]) if (t.startsWith(`${k}/`)) return k;
  const n = (file.name || "").toLowerCase();
  if (/\.(jpe?g|png|webp|heic|heif|gif)$/.test(n)) return "image";
  if (/\.(mp4|mov|webm|mkv|m4v)$/.test(n)) return "video";
  if (/\.(mp3|m4a|ogg|oga|wav|aac|opus|weba)$/.test(n)) return "audio";
  return null;
}

/** A video's length in ms, read from its header without loading it. null if the browser can't tell. */
export function videoDuration(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (ms) => {
      URL.revokeObjectURL(url);
      v.removeAttribute("src");
      resolve(ms);
    };
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : null);
    v.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    v.src = url;
  });
}

/**
 * Checks a file before uploading. Returns a message for the person, or "" if it's fine.
 * kinds: what this place takes. maxVideoMs: a shorter limit, such as 3 minutes for shorts.
 */
export async function checkFile(file, { kinds = ["image", "video"], maxVideoMs = MAX_VIDEO_MS, tooLongHint = "" } = {}) {
  const kind = kindOf(file);
  if (!kind || !kinds.includes(kind)) {
    const names = { image: "photo", video: "video", audio: "audio clip" };
    return `${file.name || "That file"} isn't a ${kinds.map((k) => names[k]).join(" or ")}`;
  }
  if (!file.size) return `${file.name || "That file"} is empty`;
  // Photos are shrunk before upload, so only refuse ones far beyond what shrinking can fix.
  const limit = kind === "image" ? 4 * LIMITS.image : LIMITS[kind];
  if (file.size > limit) {
    const label = { image: "Photos", video: "Videos", audio: "Audio clips" }[kind];
    return `${file.name} is ${formatBytes(file.size)}. ${label} can be up to ${formatBytes(LIMITS[kind])}`;
  }
  if (kind === "video") {
    const ms = await videoDuration(file);
    if (ms && ms > maxVideoMs + 999) {
      return `This video is ${clock(ms)} long. ${maxVideoMs < MAX_VIDEO_MS ? `Shorts can be up to ${clock(maxVideoMs)}` : "Videos can be up to 1 hour"}.${tooLongHint ? ` ${tooLongHint}` : ""}`;
    }
  }
  return "";
}

/**
 * Shrinks a big photo in the browser before it's sent: a 12 MB phone photo becomes well under
 * 1 MB, which uploads in a fraction of the time. The server would shrink it anyway.
 * Returns the original file when it's small already, or when the browser can't read it (HEIC).
 */
export async function shrinkPhoto(file) {
  if (kindOf(file) !== "image" || /gif$/i.test(file.type) || !window.createImageBitmap) return file;
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return file;
  }
  try {
    const side = Math.max(bmp.width, bmp.height);
    if (side <= PHOTO_MAX_SIDE && file.size <= PHOTO_SHRINK_BYTES) return file;
    const scale = Math.min(1, PHOTO_MAX_SIDE / side);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // see-through parts become white, as the server does
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
  } finally {
    bmp.close?.();
  }
}

// While anything is uploading, leaving the page asks first.
let active = 0;
window.addEventListener("beforeunload", (e) => {
  if (active > 0) e.preventDefault();
});

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(t);
      reject(new DOMException("Upload cancelled", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });

/** One attempt at sending the file. */
function send(file, capture, signal, onBytes, sealed) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    // Videos answer after a few seconds at most, then the app follows the conversion itself.
    xhr.open("POST", sealed ? "/api/media/sealed" : kindOf(file) === "video" ? "/api/media?wait=3" : "/api/media");
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded, e.total);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON (a proxy error page) */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      if (xhr.status === 401 && getToken()) window.dispatchEvent(new Event("session-expired"));
      const message = data.error || (xhr.status === 413 ? "That file is too large" : xhr.status === 429 ? "Too many uploads. Wait a moment and try again" : "Upload failed");
      reject(new ApiError(message, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError("Upload failed. Check your connection", 0));
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    const form = new FormData();
    // The camera ticket goes first so the server checks it before taking the file.
    if (capture) form.append("capture", capture);
    form.append("file", file);
    xhr.send(form);
  });
}

/** Connection trouble or a busy server is worth another try; a refused file is not. */
export const retryable = (e) => e instanceof ApiError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500);

/**
 * Uploads a photo, video or audio file and resolves with the media once it's ready to post.
 *
 * onUpdate gets { phase, progress, loaded, total, detail }:
 *   preparing (shrinking a photo), uploading (progress 0..1 with bytes and time left),
 *   retrying, processing (a video converting on the server, progress 0..1).
 * signal (an AbortController's) cancels it.
 * sealed: the file is already encrypted, so it's stored as it is. Resolves with { id, url }.
 */
export async function upload(file, { capture, signal, onUpdate, sealed } = {}) {
  const update = (u) => onUpdate?.(u);
  active++;
  // In the Android app, the sending goes on when the app leaves the screen.
  const background = keepUploading(file);
  try {
    let body = file;
    if (!capture && !sealed) {
      update({ phase: "preparing", progress: 0 });
      body = await shrinkPhoto(file);
    }
    let media;
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
      const started = performance.now();
      let speed = 0; // bytes per second, smoothed
      let last = { t: started, loaded: 0 };
      update({ phase: "uploading", progress: 0, loaded: 0, total: body.size });
      try {
        media = await send(body, capture, signal, (loaded, total) => {
          const now = performance.now();
          if (now - last.t > 250) {
            const s = ((loaded - last.loaded) * 1000) / (now - last.t);
            speed = speed ? speed * 0.8 + s * 0.2 : s;
            last = { t: now, loaded };
          }
          background.progress(loaded / total);
          const left = speed > 0 && now - started > 1500 ? formatLeft((total - loaded) / speed) : "";
          update({
            phase: "uploading",
            progress: loaded / total,
            loaded,
            total,
            detail: total > 2 * 1024 * 1024 ? `${formatBytes(loaded)} of ${formatBytes(total)}${left ? ` · ${left}` : ""}` : "",
          });
        }, sealed);
        break;
      } catch (e) {
        // A camera ticket works once, so a camera shot isn't resent.
        if (capture || attempt >= RETRIES || !retryable(e)) throw e;
        const wait = 1000 * 2 ** attempt;
        update({ phase: "retrying", progress: 0, detail: `Connection trouble. Trying again (${attempt + 1} of ${RETRIES})…` });
        await sleep(wait, signal);
      }
    }
    background.done();
    if (sealed) return media;
    // Long videos convert in the background: follow along until they're ready.
    return await follow(media, { signal, onUpdate });
  } catch (e) {
    background.done(e);
    throw e;
  } finally {
    active--;
  }
}

/** Follows a video converting on the server until it's ready. onUpdate gets { phase: "processing", progress }. */
export async function follow(media, { signal, onUpdate } = {}) {
  let misses = 0;
  while (media.status === "processing") {
    onUpdate?.({ phase: "processing", progress: media.progress || 0 });
    await sleep(1500, signal);
    try {
      media = await api(`/media/${media.id}`, { signal });
      misses = 0;
    } catch (e) {
      if (e.name === "AbortError" || !retryable(e) || ++misses > 20) throw e;
    }
  }
  if (media.status === "failed") throw new ApiError(media.error || "We couldn't process that file", 400);
  return media;
}

/**
 * Trims and crops an uploaded video on the server: { start_ms, end_ms, crop: {x, y, w, h} }.
 * Resolves with the new video once it's converted. The original upload stays as it was.
 */
export async function editVideo(id, edit, { signal, onUpdate } = {}) {
  onUpdate?.({ phase: "editing", progress: 0 });
  const media = await api(`/media/${id}/edit?wait=3`, { method: "POST", body: edit, signal });
  return follow(media, { signal, onUpdate: (u) => onUpdate?.({ ...u, phase: "editing" }) });
}

/** Sets a video's cover to a picture (a JPEG blob). Resolves with the updated media. */
export async function setCover(id, blob, { signal } = {}) {
  const form = new FormData();
  form.append("file", blob, "cover.jpg");
  return api(`/media/${id}/cover`, { method: "POST", form, signal });
}

/** What to show under an upload in progress. */
export function describe(u) {
  if (!u) return "";
  const pct = `${Math.round((u.progress || 0) * 100)}%`;
  switch (u.phase) {
    case "preparing":
      return "Getting it ready…";
    case "uploading":
      return u.progress >= 1 ? "Processing…" : `Uploading ${pct}`;
    case "retrying":
      return u.detail;
    case "processing":
      return u.progress > 0 ? `Processing ${pct}` : "Waiting to process…";
    case "editing":
      return u.progress > 0 ? `Applying your edits ${pct}` : "Applying your edits…";
    case "cover":
      return "Saving the cover…";
    default:
      return "";
  }
}

/** How full a progress bar is: the upload, then (for videos) the conversion, each 0 to 1. */
export function barValue(u) {
  return u && (u.phase === "uploading" || u.phase === "processing" || u.phase === "editing") ? u.progress || 0 : 0;
}

/** Simple form: uploads and reports upload progress (0..1) only. */
export function uploadMedia(file, onProgress, capture) {
  return upload(file, { capture, onUpdate: (u) => u.phase === "uploading" && onProgress?.(u.progress) });
}
