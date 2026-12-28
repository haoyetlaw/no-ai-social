import { tr } from "./tr";
/**
 * Words the person types onto a photo or video. The preview, the saved photo and the layer that
 * goes over a video are all drawn by drawTexts(), so they look the same.
 *
 * A text is { id, text, x, y, size, turn, color, look, font }. x and y are where its middle is, as
 * shares of the frame, and size is a share of the frame's short side.
 */
export const MAX_TEXTS = 10;
export const MAX_TEXT_LENGTH = 150;
export const SIZES = { min: 0.03, max: 0.3 };

export const FONTS = [
  { key: "clean", label: tr("Clean"), css: '"Inter Variable", "Inter", "IBM Plex Sans Arabic", system-ui, -apple-system, "Segoe UI", sans-serif', weight: 700 },
  { key: "classic", label: tr("Classic"), css: 'Georgia, "Times New Roman", "Noto Serif", "Songti SC", serif', weight: 700 },
  { key: "typed", label: tr("Typewriter"), css: '"Courier New", Courier, "Noto Sans Mono", monospace', weight: 700 },
];

export const LOOKS = [
  { key: "plain", label: tr("Plain|text style") },
  { key: "box", label: tr("Label|text style") },
  { key: "outline", label: tr("Outline") },
];

export const COLORS = [
  { value: "#ffffff", label: tr("White") },
  { value: "#16130f", label: tr("Black") },
  { value: "#f4c430", label: tr("Yellow") },
  { value: "#ff8a3d", label: tr("Orange") },
  { value: "#e5484d", label: tr("Red") },
  { value: "#f58cb8", label: tr("Pink") },
  { value: "#3b82f6", label: tr("Blue") },
  { value: "#2f9e6e", label: tr("Green") },
];

export const newText = (color = "#ffffff") => ({ id: `${Date.now()}-${Math.random()}`, text: "", x: 0.5, y: 0.5, size: 0.09, turn: 0, color, look: "plain", font: "clean" });

/** The texts that say something. */
export const written = (texts) => (texts || []).filter((t) => t.text.trim());

/** Black or white, whichever reads best on a color. */
export function against(color) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#16130f" : "#ffffff";
}

const words = window.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const letters = window.Intl?.Segmenter ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const split = (by, text, otherwise) => (by ? Array.from(by.segment(text), (s) => s.segment) : otherwise(text));

/** Breaks a line where the frame ends: between words, or inside one that is wider than the frame. */
function wrap(ctx, line, width) {
  const fits = (s) => ctx.measureText(s.trimEnd()).width <= width;
  const out = [];
  let now = "";
  for (const part of split(words, line, (t) => t.split(/(?<=\s)/))) {
    if (fits(now + part)) {
      now += part;
      continue;
    }
    if (now.trim()) out.push(now.trimEnd());
    now = "";
    for (const letter of fits(part) ? [part] : split(letters, part, Array.from)) {
      if (now && !fits(now + letter)) {
        out.push(now);
        now = "";
      }
      now += letter;
    }
    now = now.trimStart();
  }
  return [...out, now.trimEnd()];
}

function layout(ctx, w, h, t) {
  const font = FONTS.find((f) => f.key === t.font) || FONTS[0];
  const px = t.size * Math.min(w, h);
  ctx.font = `${font.weight} ${px}px ${font.css}`;
  const pad = px * 0.35;
  const lines = t.text.split("\n").flatMap((l) => wrap(ctx, l, w * 0.94 - pad * 2));
  const line = px * 1.22;
  return { px, pad, lines, line, w: Math.max(px, ...lines.map((l) => ctx.measureText(l).width)) + pad * 2, h: lines.length * line + pad };
}

let measuring;
/** How much room a text takes in a frame of w by h, before it's turned. */
export function textBox(w, h, t) {
  measuring ||= document.createElement("canvas").getContext("2d");
  return layout(measuring, w, h, t);
}

/** Draws the texts over a frame of w by h pixels. */
export function drawTexts(ctx, w, h, texts) {
  for (const t of written(texts)) {
    ctx.save();
    const box = layout(ctx, w, h, t);
    ctx.translate(t.x * w, t.y * h);
    ctx.rotate((t.turn * Math.PI) / 180);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    if (t.look === "box") {
      ctx.fillStyle = t.color;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(-box.w / 2, -box.h / 2, box.w, box.h, box.px * 0.25);
      else ctx.rect(-box.w / 2, -box.h / 2, box.w, box.h);
      ctx.fill();
    } else if (t.look === "outline") {
      ctx.strokeStyle = against(t.color);
      ctx.lineWidth = box.px * 0.16;
    } else {
      ctx.shadowColor = against(t.color) === "#ffffff" ? "rgba(255, 255, 255, .45)" : "rgba(0, 0, 0, .55)";
      ctx.shadowBlur = box.px * 0.18;
    }
    ctx.fillStyle = t.look === "box" ? against(t.color) : t.color;
    box.lines.forEach((l, i) => {
      const y = (i - (box.lines.length - 1) / 2) * box.line;
      if (t.look === "outline") ctx.strokeText(l, 0, y);
      ctx.fillText(l, 0, y);
    });
    ctx.restore();
  }
}

/** Fetches the letters the texts need, so they aren't drawn in a stand-in font. */
export const fontsFor = (texts) =>
  Promise.all(
    written(texts).map((t) => {
      const f = FONTS.find((x) => x.key === t.font) || FONTS[0];
      return document.fonts?.load(`${f.weight} 40px ${f.css}`, t.text).catch(() => {});
    })
  );

/** The layer that goes over a video of w by h: a see-through PNG in base64, or undefined without texts. */
export async function textLayer(w, h, texts) {
  if (!written(texts).length) return undefined;
  await fontsFor(texts);
  const k = Math.min(1, 1080 / Math.min(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * k);
  canvas.height = Math.round(h * k);
  drawTexts(canvas.getContext("2d"), canvas.width, canvas.height, texts);
  return canvas.toDataURL("image/png").split(",")[1];
}
