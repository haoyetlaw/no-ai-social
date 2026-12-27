import { useEffect, useRef } from "react";
import { api, hasSession } from "./api";
import { onForget } from "./cache";

// Tells the server which posts were really looked at, so their authors can see how many people
// they reached. The server counts people without keeping who they were (api/src/routes/numbers.rs).
// Posts are gathered for a few seconds and sent together, so scrolling doesn't cause requests.

const SEEN_MS = 1000;
/** A video has been seen once it has played this many seconds, or half of a very short one. */
const PLAYED = 3;
const SEND_MS = 5000;
const MOST = 100;

/** What was told already. The server counts someone once a day, so telling it again is no use. */
const told = new Set();
let waiting = []; // [kind, post id]
let timer = 0;

function send(keepalive = false) {
  clearTimeout(timer);
  timer = 0;
  while (waiting.length) {
    const body = { seen: [], finished: [] };
    waiting.splice(0, MOST).forEach(([kind, id]) => body[kind].push(id));
    // Nobody should notice when this fails.
    api("/views", { method: "POST", body, keepalive }).catch(() => {});
  }
}

function tell(kind, id) {
  const key = `${new Date().toISOString().slice(0, 10)} ${kind} ${id}`;
  if (told.has(key) || !hasSession()) return;
  told.add(key);
  waiting.push([kind, id]);
  timer ||= setTimeout(send, SEND_MS);
}

document.addEventListener("visibilitychange", () => document.hidden && send(true));
onForget(() => {
  told.clear();
  waiting = [];
});

/* ---------- posts on screen ---------- */

const watched = new Map(); // element → { id, timer }
let eyes = null;

function look(entries) {
  for (const e of entries) {
    const w = watched.get(e.target);
    if (!w) continue;
    // Half of the post, or a post so tall that it fills half of the screen.
    const shown = e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= window.innerHeight / 2);
    if (!shown) {
      clearTimeout(w.timer);
      w.timer = 0;
    } else {
      w.timer ||= setTimeout(() => {
        w.timer = 0;
        if (!document.hidden) tell("seen", w.id);
      }, SEEN_MS);
    }
  }
}

/** Put the ref on a post: it counts as seen after a second on screen. */
export function useSeen(id, on = true) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    eyes ||= new IntersectionObserver(look, { threshold: [0, 0.1, 0.25, 0.5, 0.75] });
    watched.set(el, { id, timer: 0 });
    eyes.observe(el);
    return () => {
      clearTimeout(watched.get(el)?.timer);
      watched.delete(el);
      eyes.unobserve(el);
    };
  }, [id, on]);
  return ref;
}

/* ---------- videos ---------- */

/**
 * Call the answer with the <video> on every timeupdate. It counts as seen after a few seconds of
 * playing, and as watched to the end when it gets there after playing a good part of it: jumping
 * to the end isn't watching.
 */
export function usePlayed(id) {
  const state = useRef({ last: 0, played: 0 });
  useEffect(() => {
    state.current = { last: 0, played: 0 };
  }, [id]);
  return (el) => {
    const s = state.current;
    const length = el.duration;
    if (!id || !length) return;
    const step = el.currentTime - s.last;
    // Shorts start over by themselves, sometimes between two looks at the clock.
    const nearEnd = (t) => t >= length - Math.max(length * 0.05, 0.5);
    const ended = nearEnd(el.currentTime) || (step < 0 && nearEnd(s.last));
    if (step > 0 && step < 2) s.played += step;
    s.last = el.currentTime;
    if (s.played >= Math.min(PLAYED, length / 2)) tell("seen", id);
    if (ended && s.played >= length / 4) tell("finished", id);
  };
}
