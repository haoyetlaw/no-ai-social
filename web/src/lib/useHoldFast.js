import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const HOLD_MS = 420;
const SLOP = 10; // a finger is never perfectly still
export const FAST = 2;

/**
 * Holding a finger or the mouse on a video plays it twice as fast until it's let go. Spread `hold` on what
 * covers the video. `wasHeld()` is true for the click or tap that comes from letting go, which isn't one.
 */
export function useHoldFast(video, normal = 1) {
  const [fast, setFast] = useState(false);
  const press = useRef({ timer: 0, x: 0, y: 0, el: null, held: false, touch: false });
  const usual = useRef(normal);
  useEffect(() => {
    usual.current = normal;
  }, [normal]);

  const release = useCallback(() => {
    const p = press.current;
    clearTimeout(p.timer);
    if (!p.el) return;
    p.el.playbackRate = usual.current;
    p.el = null;
    setFast(false);
  }, []);
  useEffect(() => release, [release]);

  const hold = useMemo(() => ({
    onPointerDown: (e) => {
      release();
      const p = Object.assign(press.current, { x: e.clientX, y: e.clientY, held: false, touch: e.pointerType === "touch" });
      if (!e.isPrimary || e.button) return;
      p.timer = setTimeout(() => {
        const v = video.current;
        if (!v || v.paused) return;
        p.held = true;
        p.el = v;
        v.playbackRate = FAST;
        if (p.touch) navigator.vibrate?.(10);
        setFast(true);
      }, HOLD_MS);
    },
    onPointerMove: (e) => {
      const p = press.current;
      if (!p.held && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) clearTimeout(p.timer);
    },
    onPointerUp: release,
    onPointerCancel: release, // the browser took over, to scroll
    onPointerLeave: release,
    onContextMenu: (e) => press.current.touch && e.preventDefault(),
  }), [video, release]);

  return { fast, hold, wasHeld: useCallback(() => press.current.held, []) };
}
