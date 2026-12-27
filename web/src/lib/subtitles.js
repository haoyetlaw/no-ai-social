// Subtitles on videos: written by the person who posts, never generated.
// A line is {start, end, text}, with times in milliseconds.
import { useEffect, useState, useSyncExternalStore } from "react";
import { access, onAccess, setAccess } from "./a11y";
import { api } from "./api";

export const MAX_TEXT = 200;
export const MAX_LINES = 3000;

/* ---------- times ---------- */

/** 65400 → "1:05.4" */
export function clock(ms) {
  const tenths = Math.round(ms / 100);
  const s = Math.floor(tenths / 10);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const two = (n) => String(n).padStart(2, "0");
  return `${h ? `${h}:${two(m)}` : m}:${two(s % 60)}.${tenths % 10}`;
}

/** "1:05.4", "65,4" or "00:01:05,400" → 65400. Null when it isn't a time. */
export function parseClock(text) {
  const m = text.trim().match(/^(?:(?:(\d+):)?(\d+):)?(\d+)(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  return ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3])) * 1000 + Number((m[4] || "").padEnd(3, "0"));
}

/**
 * Which way a line is written, from its first letter: Arabic, Hebrew and their neighbours go from
 * right to left. Not left to dir="auto" while typing: in Safari the cursor then jumps to the front
 * after a first character that has no direction, like the [ of [laughter].
 */
export const direction = (text) => (/^\P{L}*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(text) ? "rtl" : "ltr");

/* ---------- files ---------- */

const plain = document.createElement("textarea");
const withoutMarks = (text) => {
  // <i>, <v Name> and {\an8} are styling. A textarea turns &amp; into & and never runs anything.
  plain.innerHTML = text.replace(/<\/?[a-z][^>]*>|<[\d:.]+>|\{\\[^}]*\}/gi, "").replace(/</g, "&lt;");
  return plain.value.trim();
};

/** A line too long to show at once becomes several, each with its share of the time. */
function split(line) {
  if (line.text.length <= MAX_TEXT) return [line];
  const parts = [];
  let rest = line.text.replace(/\s+/g, " ");
  while (rest.length > MAX_TEXT) {
    const at = rest.lastIndexOf(" ", MAX_TEXT);
    const cut = at > 0 ? at : MAX_TEXT;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  const each = (line.end - line.start) / parts.length;
  return parts.map((text, i) => ({ start: Math.round(line.start + each * i), end: Math.round(line.start + each * (i + 1)), text }));
}

/** Reads .srt and .vtt, which differ only in details that don't matter here. */
export function parseSubtitles(file) {
  const out = [];
  for (const block of file.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    const rows = block.split("\n");
    const at = rows.findIndex((r) => r.includes("-->"));
    if (at < 0) continue;
    const [from, to] = rows[at].split("-->").map((t) => parseClock(t.trim().split(/\s+/)[0]));
    const text = withoutMarks(rows.slice(at + 1).join("\n"));
    if (from == null || to == null || to <= from || !text) continue;
    out.push(...split({ start: from, end: to, text }));
  }
  return out.sort((a, b) => a.start - b.start);
}

export async function readSubtitles(file) {
  if (file.size > 2_000_000) throw new Error("That file is too big to be subtitles.");
  const bytes = await file.arrayBuffer();
  const [a, b] = new Uint8Array(bytes);
  let text;
  if (a === 0xff && b === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
  else if (a === 0xfe && b === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
  else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("windows-1252").decode(bytes); // what older programs save
    }
  }
  const lines = parseSubtitles(text);
  if (!lines.length) throw new Error("No subtitles were found in that file. Pick an .srt or .vtt file.");
  if (lines.length > MAX_LINES) throw new Error(`A video can have up to ${MAX_LINES} lines of subtitles.`);
  return lines;
}

/** Moves lines along when the video they belong to is trimmed. What falls outside goes. */
export function trimSubtitles(lines, cut, length = Infinity) {
  return lines
    .map((l) => ({ ...l, start: Math.max(0, l.start - cut), end: Math.min(length, l.end - cut) }))
    .filter((l) => l.end > l.start);
}

/* ---------- watching ---------- */

const loaded = new Map(); // post id → a promise of its subtitles, one list for each photo or video

export function loadSubtitles(postId) {
  if (!loaded.has(postId)) {
    const job = api(`/posts/${postId}/subtitles`);
    loaded.set(postId, job);
    job.catch(() => loaded.delete(postId));
  }
  return loaded.get(postId);
}
export const forgetSubtitles = (postId) => loaded.delete(postId);

/** Whether to show subtitles: one choice for every video, kept on this device. */
export function useSubtitlesOn() {
  const on = useSyncExternalStore(onAccess, () => access().subtitles);
  return [on, () => setAccess({ subtitles: !access().subtitles })];
}

const tracks = new WeakMap();
function trackOf(el) {
  if (!tracks.has(el)) tracks.set(el, el.addTextTrack("subtitles", "Subtitles"));
  return tracks.get(el);
}

/**
 * What to show now under the video in `ref`. `ready` turns true once the video is worth loading
 * subtitles for. `src` changes when the player swaps in another <video>.
 */
export function useSubtitles(ref, { postId, index = 0, media, ready = true, src }) {
  const [on] = useSubtitlesOn();
  const [lines, setLines] = useState(null);
  const [text, setText] = useState("");
  const wanted = on && ready && !!postId && media.subtitles;

  useEffect(() => {
    if (!wanted) return;
    let here = true;
    loadSubtitles(postId).then((all) => here && setLines(all[index] || []), () => {});
    return () => { here = false; };
  }, [wanted, postId, index, media]);

  // The browser keeps time. It only draws them itself in the iPhone's own full screen and in
  // picture in picture, where nothing of ours can be on top.
  useEffect(() => {
    const el = ref.current;
    if (!el || !wanted || !lines?.length) return;
    const track = trackOf(el);
    const cues = lines.map((l, i) => {
      const cue = new VTTCue(l.start / 1000, l.end / 1000, l.text.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
      cue.id = String(i);
      return cue;
    });
    cues.forEach((c) => track.addCue(c));
    const show = () => setText([...(track.activeCues || [])].map((c) => lines[Number(c.id)]?.text).join("\n"));
    const place = () => { track.mode = el.webkitDisplayingFullscreen || (el.webkitPresentationMode || "inline") !== "inline" ? "showing" : "hidden"; };
    const spots = ["webkitbeginfullscreen", "webkitendfullscreen", "webkitpresentationmodechanged"];
    place();
    show();
    track.addEventListener("cuechange", show);
    spots.forEach((e) => el.addEventListener(e, place));
    return () => {
      track.removeEventListener("cuechange", show);
      spots.forEach((e) => el.removeEventListener(e, place));
      cues.forEach((c) => track.removeCue(c));
      track.mode = "disabled";
      setText("");
    };
  }, [ref, wanted, lines, src]);

  return text;
}
