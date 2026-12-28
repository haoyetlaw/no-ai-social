import { ApiError } from "./api";
import { tr } from "./tr";

/**
 * What a photo's file says about itself: made by AI ("generated"), changed with AI ("edited"), or
 * nothing (""). The server reads this too (worker/app/ai_label.py, keep the two alike), but making
 * a photo smaller or editing it here takes the label out, so it's read from the original first.
 */
const CHANGED = "compositeWithTrainedAlgorithmicMedia";
const MADE = "trainedAlgorithmicMedia";
const CAMERA = /digitalsourcetype\/(?:digitalCapture|computationalCapture|compositeCapture)/;
const SETTINGS = /Steps: \d+, Sampler: |S\0t\0e\0p\0s\0:\0 \0[\0-9, ]{2,16}S\0a\0m\0p\0l\0e\0r\0:|"class_type": ?"KSampler/;

export async function aiLabel(file) {
  let text;
  try {
    // One character for each byte, so the words can be looked for as they are.
    text = new TextDecoder("latin1").decode(await file.arrayBuffer());
  } catch {
    return ""; // the upload itself will say what's wrong
  }
  if (text.includes(CHANGED)) return "edited";
  if (text.includes(MADE)) return CAMERA.test(text) ? "edited" : "generated";
  return SETTINGS.test(text) ? "generated" : "";
}

/** Stops a file that says AI made it. `label` is what aiLabel or the server found. */
export function refuseGenerated(label) {
  if (label === "generated") throw new ApiError(tr("This file says AI made it, and Human is for things people made. If that's wrong, write to us from Help"), 400);
}
