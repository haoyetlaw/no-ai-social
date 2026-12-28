import { aiLabel } from "./aiLabel";
import { ApiError, api } from "./api";
import { usesLess } from "./data";
import { keepUploading } from "./phone";
import { KEEP, sendInPieces, WORTH_PIECES } from "./pieces";
import { cancelled, retryable, send, sleep } from "./sending";
import { listOf, tr, trServer } from "./tr";

export { retryable };

/** What the server accepts. Checked here first so nobody waits for an upload that will be refused. */
export const LIMITS = {
  image: 20 * 1024 * 1024,
  video: 1024 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
};
const MAX_VIDEO_MS = 60 * 60 * 1000;
/** Photos bigger than this (on their long side, or in bytes) are shrunk in the browser first. */
const PHOTO_MAX_SIDE = 2048;
/** The same when using less data. The server keeps photos at this size anyway (worker/app/media.py). */
const PHOTO_LESS_SIDE = 1440;
const PHOTO_SHRINK_BYTES = 1.5 * 1024 * 1024;
const RETRIES = 3;

export function formatBytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatLeft(s) {
  if (s < 10) return tr("a few seconds left");
  if (s < 60) return tr("{n} sec left", { n: Math.round(s / 5) * 5 });
  if (s < 3600) return tr("about {m} min left", { m: Math.round(s / 60) });
  return tr("about {h} h {m} min left", { h: Math.floor(s / 3600), m: Math.round((s % 3600) / 60) });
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
    const names = { image: tr("photo"), video: tr("video"), audio: tr("audio clip") };
    return tr("{name} isn't a {kinds}", { name: file.name || tr("That file"), kinds: listOf(kinds.map((k) => names[k]), "disjunction") });
  }
  if (!file.size) return tr("{name} is empty", { name: file.name || tr("That file") });
  // Photos are shrunk before upload, so only refuse ones far beyond what shrinking can fix.
  const limit = kind === "image" ? 4 * LIMITS.image : LIMITS[kind];
  if (file.size > limit) {
    const label = { image: tr("Photos"), video: tr("Videos"), audio: tr("Audio clips") }[kind];
    return tr("{name} is {n}. {label} can be up to {limit}", { name: file.name, n: formatBytes(file.size), label, limit: formatBytes(LIMITS[kind]) });
  }
  if (kind === "video") {
    const ms = await videoDuration(file);
    if (ms && ms > maxVideoMs + 999) {
      return `${maxVideoMs < MAX_VIDEO_MS ? tr("This video is {length} long. Shorts can be up to {max}.", { length: clock(ms), max: clock(maxVideoMs) }) : tr("This video is {length} long. Videos can be up to 1 hour.", { length: clock(ms) })}${tooLongHint ? ` ${tooLongHint}` : ""}`;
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
    const most = usesLess() ? PHOTO_LESS_SIDE : PHOTO_MAX_SIDE;
    if (side <= most && file.size <= PHOTO_SHRINK_BYTES) return file;
    const scale = Math.min(1, most / side);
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

/** One attempt at sending the whole file. */
function sendWhole(file, { capture, label, sealed, signal, onBytes }) {
  const form = new FormData();
  // The camera ticket goes first so the server checks it before taking the file.
  if (capture) form.append("capture", capture);
  if (label) form.append("ai_label", label);
  form.append("file", file);
  // Videos answer after a few seconds at most, then the app follows the conversion itself.
  return send(sealed ? "/media/sealed" : kindOf(file) === "video" ? "/media?wait=3" : "/media", form, { signal, onBytes });
}

/** Turns bytes sent into what the person sees: a share, sizes and the time left. */
function meter(update) {
  const started = performance.now();
  let speed = 0; // bytes per second, smoothed
  let last = null;
  return (loaded, total) => {
    const now = performance.now();
    last ||= { t: now, loaded };
    // Going back to resend something isn't speed.
    if (loaded < last.loaded) last = { t: now, loaded };
    if (now - last.t > 250) {
      const s = ((loaded - last.loaded) * 1000) / (now - last.t);
      speed = speed ? speed * 0.8 + s * 0.2 : s;
      last = { t: now, loaded };
    }
    const left = speed > 0 && now - started > 1500 ? formatLeft((total - loaded) / speed) : "";
    update({
      phase: "uploading",
      progress: loaded / total,
      loaded,
      total,
      detail: total > 2 * 1024 * 1024 ? `${tr("{done} of {total}", { done: formatBytes(loaded), total: formatBytes(total) })}${left ? ` · ${left}` : ""}` : "",
    });
  };
}

/**
 * Uploads a photo, video or audio file and resolves with the media once it's ready to post.
 *
 * onUpdate gets { phase, progress, loaded, total, detail }:
 *   preparing (shrinking a photo), uploading (progress 0..1 with bytes and time left),
 *   retrying, processing (a video converting on the server, progress 0..1).
 * signal (an AbortController's) cancels it.
 * source: the photo that `file` was edited from, if it was.
 * sealed: the file is already encrypted, so it's stored as it is. Resolves with { id, url }.
 */
export async function upload(file, { capture, signal, onUpdate, source, sealed } = {}) {
  const update = (u) => onUpdate?.(u);
  active++;
  // In the Android app, the sending goes on when the app leaves the screen.
  const background = keepUploading(file);
  try {
    let body = file;
    let label = "";
    if (!capture && !sealed) {
      update({ phase: "preparing", progress: 0 });
      if (kindOf(file) === "image") label = await aiLabel(source || file);
      body = await shrinkPhoto(file);
    }
    if (signal?.aborted) throw cancelled();
    let media;
    let done = null;
    if (body.size > WORTH_PIECES && !capture) {
      const show = meter(update);
      update({ phase: "uploading", progress: 0, loaded: 0, total: body.size });
      ({ answer: media, done } = await sendInPieces(body, {
        signal,
        sealed,
        onBytes: (loaded, total) => {
          background.progress(loaded / total);
          show(loaded, total);
        },
        onWait: (progress) => update({ phase: "retrying", progress, detail: tr("Waiting for a connection. It goes on where it stopped") }),
      }));
    }
    for (let attempt = 1; !media; attempt++) {
      const show = meter(update);
      update({ phase: "uploading", progress: 0, loaded: 0, total: body.size });
      try {
        media = await sendWhole(body, {
          capture,
          label,
          sealed,
          signal,
          onBytes: (loaded, total) => {
            background.progress(loaded / total);
            show(loaded, total);
          },
        });
      } catch (e) {
        // A camera ticket works once, so a camera shot isn't resent.
        if (capture || attempt >= RETRIES || !retryable(e)) throw e;
        const wait = 1000 * 2 ** attempt;
        update({ phase: "retrying", progress: 0, detail: tr("Connection trouble. Trying again ({i} of {tries})…", { i: attempt + 1, tries: RETRIES }) });
        await sleep(wait, signal);
      }
    }
    background.done();
    if (sealed) {
      done?.();
      return media;
    }
    // Long videos convert in the background: follow along until they're ready.
    try {
      const ready = await follow(media, { signal, onUpdate });
      done?.();
      return ready;
    } catch (e) {
      // If only the connection went, trying again finds the same video.
      if (!retryable(e) && signal?.reason !== KEEP) done?.();
      throw e;
    }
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
  if (media.status === "failed") throw new ApiError(trServer(media.error) || tr("We couldn't process that file"), 400);
  return media;
}

/**
 * Changes an uploaded video on the server: { start_ms, end_ms, crop: {x, y, w, h}, turn, flip, mute, overlay }.
 * Resolves with the new video once it's converted. The original upload stays as it was.
 */
export async function editVideo(id, edit, { signal, onUpdate } = {}) {
  onUpdate?.({ phase: "editing", progress: 0 });
  const media = await api(`/media/${id}/edit?wait=3`, { method: "POST", body: edit, signal });
  return follow(media, { signal, onUpdate: (u) => onUpdate?.({ ...u, phase: "editing" }) });
}

/**
 * Sets a video's cover to a picture (a JPEG blob). Resolves with the updated media.
 * label: what the picture's file said about AI before it was cropped.
 */
export async function setCover(id, blob, { label, signal } = {}) {
  const form = new FormData();
  if (label) form.append("ai_label", label);
  form.append("file", blob, "cover.jpg");
  return api(`/media/${id}/cover`, { method: "POST", form, signal });
}

/** What to show under an upload in progress. */
export function describe(u) {
  if (!u) return "";
  const pct = `${Math.round((u.progress || 0) * 100)}%`;
  switch (u.phase) {
    case "preparing":
      return tr("Getting it ready…");
    case "uploading":
      return u.progress >= 1 ? tr("Processing…") : tr("Uploading {pct}", { pct });
    case "retrying":
      return u.detail;
    case "processing":
      return u.progress > 0 ? tr("Processing {pct}", { pct }) : tr("Waiting to process…");
    case "editing":
      return u.progress > 0 ? tr("Applying your edits {pct}", { pct }) : tr("Applying your edits…");
    case "cover":
      return tr("Saving the cover…");
    default:
      return "";
  }
}

/** How full a progress bar is: the upload, then (for videos) the conversion, each 0 to 1. */
export function barValue(u) {
  return u && (u.phase === "uploading" || u.phase === "retrying" || u.phase === "processing" || u.phase === "editing") ? u.progress || 0 : 0;
}

/** Simple form: uploads and reports upload progress (0..1) only. */
export function uploadMedia(file, onProgress, capture) {
  return upload(file, { capture, onUpdate: (u) => u.phase === "uploading" && onProgress?.(u.progress) });
}
