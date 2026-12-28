import { drawTexts, fontsFor, written } from "./photoText";
import { tr } from "./tr";
/**
 * The photo editor's darkroom: crop, turn, straighten and classic light and color changes,
 * done with plain arithmetic on the pixels. Nothing is generated or guessed: every result
 * can be reproduced by hand in any photo app.
 *
 * An edit is a plain object (see BLANK). render() draws it at any size, so the preview and
 * the saved photo come from the same code.
 */

export const ASPECTS = [
  { key: "original", label: tr("Original") },
  { key: "1:1", label: tr("Square"), ratio: 1 },
  { key: "4:5", label: "4:5", ratio: 4 / 5 },
  { key: "3:4", label: "3:4", ratio: 3 / 4 },
  { key: "16:9", label: "16:9", ratio: 16 / 9 },
  { key: "9:16", label: "9:16", ratio: 9 / 16 },
];

/** Sliders, each from -100 to 100 (vignette and fade from 0). */
export const ADJUSTMENTS = [
  { key: "brightness", label: tr("Brightness") },
  { key: "contrast", label: tr("Contrast") },
  { key: "saturation", label: tr("Saturation") },
  { key: "warmth", label: tr("Warmth") },
  { key: "highlights", label: tr("Highlights") },
  { key: "shadows", label: tr("Shadows") },
  { key: "fade", label: tr("Fade"), min: 0 },
  { key: "vignette", label: tr("Vignette"), min: 0 },
];

/** Looks: fixed recipes of the same sliders, like film stocks. */
export const FILTERS = [
  { key: "none", label: tr("Original"), recipe: {} },
  { key: "warm", label: tr("Golden"), recipe: { warmth: 30, saturation: 10, highlights: -10 } },
  { key: "cool", label: tr("Coast"), recipe: { warmth: -28, contrast: 8 } },
  { key: "vivid", label: tr("Vivid"), recipe: { saturation: 35, contrast: 15 } },
  { key: "film", label: tr("Film"), recipe: { fade: 18, warmth: 12, contrast: 10, saturation: -8 } },
  { key: "matte", label: tr("Matte"), recipe: { fade: 32, contrast: -12, saturation: -12 } },
  { key: "mono", label: tr("Mono"), recipe: { saturation: -100, contrast: 12 } },
  { key: "noir", label: tr("Noir"), recipe: { saturation: -100, contrast: 45, shadows: -20, vignette: 35 } },
  { key: "sepia", label: tr("Sepia"), recipe: { sepia: 100, contrast: 5 } },
  { key: "dusk", label: tr("Dusk"), recipe: { warmth: 18, fade: 12, highlights: -20, vignette: 25 } },
];

export const BLANK = {
  aspect: "original",
  rotate: 0, // quarter turns: 0, 90, 180, 270
  straighten: 0, // degrees, -45 to 45
  flip: false,
  zoom: 1,
  pan: { x: 0, y: 0 }, // where the photo sits, as shares of the frame's width and height
  filter: "none",
  strength: 100, // how much of the filter, 0 to 100
  adjust: {},
  texts: [], // see lib/photoText.js
};

export const isBlank = (e) =>
  !e ||
  (e.aspect === "original" && !e.rotate && !e.straighten && !e.flip && e.zoom === 1 && (e.filter === "none" || !e.strength) &&
    !Object.values(e.adjust || {}).some(Boolean) && !written(e.texts).length);

/** The frame (in the photo's own pixels) and the turn and scale that fill it. */
export function geometry(w, h, e, ratio = null) {
  const quarter = e.rotate % 180 !== 0;
  const rw = quarter ? h : w;
  const rh = quarter ? w : h;
  const a = ratio ?? ASPECTS.find((x) => x.key === e.aspect)?.ratio ?? rw / rh;
  let fw = rw;
  let fh = rw / a;
  if (fh > rh) {
    fh = rh;
    fw = rh * a;
  }
  const theta = ((e.rotate + e.straighten) * Math.PI) / 180;
  const c = Math.abs(Math.cos(theta));
  const s = Math.abs(Math.sin(theta));
  // The smallest scale at which the turned photo still covers the whole frame.
  const cover = Math.max((fw * c + fh * s) / w, (fw * s + fh * c) / h);
  return { fw, fh, theta, scale: cover * e.zoom };
}

/** Whether the turned, scaled photo covers the frame with the photo's middle at pan. */
function covers(w, h, g, pan) {
  const cx = pan.x * g.fw;
  const cy = pan.y * g.fh;
  const cos = Math.cos(-g.theta);
  const sin = Math.sin(-g.theta);
  for (const [px, py] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const vx = (px * g.fw) / 2 - cx;
    const vy = (py * g.fh) / 2 - cy;
    const ix = (vx * cos - vy * sin) / g.scale;
    const iy = (vx * sin + vy * cos) / g.scale;
    if (Math.abs(ix) > w / 2 + 0.5 || Math.abs(iy) > h / 2 + 0.5) return false;
  }
  return true;
}

/** Mirrors what's in the frame, however the photo was turned and moved before. */
export const mirrored = (e) => ({ flip: !e.flip, rotate: (360 - e.rotate) % 360, straighten: -e.straighten || 0, pan: { x: -e.pan.x || 0, y: e.pan.y } });

/** Keeps the photo covering the frame: moves pan back toward the middle as little as needed. */
export function clampPan(w, h, e, ratio = null) {
  const g = geometry(w, h, e, ratio);
  if (covers(w, h, g, e.pan)) return e.pan;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (covers(w, h, g, { x: e.pan.x * mid, y: e.pan.y * mid })) lo = mid;
    else hi = mid;
  }
  return { x: e.pan.x * lo, y: e.pan.y * lo };
}

/** The sliders that apply: the filter's recipe at its strength, plus the person's own. */
export function settings(e) {
  const recipe = FILTERS.find((f) => f.key === e.filter)?.recipe || {};
  const k = (e.strength ?? 100) / 100;
  const out = {};
  for (const key of new Set([...Object.keys(recipe), ...Object.keys(e.adjust || {})])) {
    out[key] = (recipe[key] || 0) * k + (e.adjust?.[key] || 0);
  }
  return out;
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

/** Changes the pixels in place: light, color and vignette. */
export function applyLight(data, width, height, e) {
  const s = settings(e);
  const bright = s.brightness || 0;
  const contrast = 1 + (s.contrast || 0) / 100;
  const warm = (s.warmth || 0) * 0.35;
  const lift = (s.fade || 0) * 0.55;
  const hi = (s.highlights || 0) * 0.5;
  const sh = (s.shadows || 0) * 0.5;
  const sat = 1 + (s.saturation || 0) / 100;
  const sepia = (s.sepia || 0) / 100;
  const vig = (s.vignette || 0) / 100;
  if (!bright && contrast === 1 && !warm && !lift && !hi && !sh && sat === 1 && !sepia && !vig) return;

  // Each channel on its own goes through a lookup table.
  const tables = [warm, 0, -warm].map((shift) => {
    const t = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      let v = i + shift + bright * 0.8;
      const n = clamp255(v) / 255;
      v += hi * n * n + sh * (1 - n) * (1 - n);
      v = (v - 128) * contrast + 128;
      v = lift + (clamp255(v) * (255 - lift)) / 255;
      t[i] = clamp255(v);
    }
    return t;
  });
  const [tr, tg, tb] = tables;
  const cx = width / 2;
  const cy = height / 2;
  const far = Math.hypot(cx, cy);
  for (let y = 0, i = 0; y < height; y++) {
    const dy = (y - cy) * (y - cy);
    for (let x = 0; x < width; x++, i += 4) {
      let r = tr[data[i]];
      let g = tg[data[i + 1]];
      let b = tb[data[i + 2]];
      if (sat !== 1) {
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        r = l + (r - l) * sat;
        g = l + (g - l) * sat;
        b = l + (b - l) * sat;
      }
      if (sepia) {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r += (sr - r) * sepia;
        g += (sg - g) * sepia;
        b += (sb - b) * sepia;
      }
      if (vig) {
        const d = Math.sqrt((x - cx) * (x - cx) + dy) / far;
        const t = d < 0.45 ? 0 : (d - 0.45) / 0.55;
        const k = 1 - vig * 0.7 * t * t * (3 - 2 * t);
        r *= k;
        g *= k;
        b *= k;
      }
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  }
}

/**
 * Draws the edited photo onto a canvas of the given width (its height follows the frame).
 * ratio, when given, overrides the edit's aspect (a video cover must match its video).
 */
export function render(canvas, img, e, width, ratio = null) {
  const w = img.naturalWidth || img.videoWidth || img.width;
  const h = img.naturalHeight || img.videoHeight || img.height;
  const g = geometry(w, h, e, ratio);
  const q = width / g.fw;
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(g.fh * q));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.save();
  ctx.translate(canvas.width / 2 + e.pan.x * canvas.width, canvas.height / 2 + e.pan.y * canvas.height);
  ctx.rotate(g.theta);
  ctx.scale(g.scale * q * (e.flip ? -1 : 1), g.scale * q);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.restore();
  const s = settings(e);
  if (Object.values(s).some(Boolean)) {
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
    applyLight(px.data, canvas.width, canvas.height, e);
    ctx.putImageData(px, 0, 0);
  }
  drawTexts(ctx, canvas.width, canvas.height, e.texts);
  return g;
}

/** The full-size result as a JPEG file, at most maxSide pixels on its long side. */
export async function exportPhoto(img, e, { name = "photo.jpg", maxSide = 2048, ratio = null, quality = 0.92 } = {}) {
  const w = img.naturalWidth || img.videoWidth || img.width;
  const h = img.naturalHeight || img.videoHeight || img.height;
  const g = geometry(w, h, e, ratio);
  const width = g.fw * Math.min(1, maxSide / Math.max(g.fw, g.fh));
  const canvas = document.createElement("canvas");
  await fontsFor(e.texts);
  render(canvas, img, e, width, ratio);
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", quality));
  if (!blob) throw new Error(tr("Couldn't save the photo"));
  return new File([blob], name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: Date.now() });
}

/** A copy at most maxSide long, which is much quicker to draw from while something is being dragged. */
export function smaller(img, maxSide) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const k = maxSide / Math.max(w, h);
  if (k >= 1) return img;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * k);
  canvas.height = Math.round(h * k);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Loads a file as an image element, upright (phone rotation applied). */
export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(tr("This photo can't be edited in the browser")));
    img.src = src;
  });
}
