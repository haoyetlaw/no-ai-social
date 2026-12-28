import { tr } from "./tr";

/** Plain backgrounds for a story that is only words. */
export const PAPERS = [
  { value: "#4b7a6d", label: tr("Green") },
  { value: "#26282c", label: tr("Black") },
  { value: "#f3ead7", label: tr("Cream") },
  { value: "#c4623f", label: tr("Clay") },
  { value: "#2f4a73", label: tr("Navy") },
  { value: "#7a4a6b", label: tr("Plum") },
  { value: "#e3b23c", label: tr("Mustard") },
];

/** A picture the size of a phone's screen in one color, to write on. */
export async function paperFile(color) {
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1920;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
  return new File([blob], "words.png", { type: "image/png", lastModified: Date.now() });
}
