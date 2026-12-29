import { useMemo, useRef } from "react";

const START = 12; // from here on it's a swipe and not a tap
const ENOUGH = 56;
const FURTHEST = 72;
const EDGE = 28; // phones use a swipe from the very edge to go back

/**
 * Calls onSwipe when a finger drags the element to the right far enough. The element follows the
 * finger and needs `touch-action: pan-y`, so scrolling still works. Spread the handlers on it.
 */
export function useSwipe(onSwipe, enabled = true) {
  const cb = useRef(onSwipe);
  cb.current = onSwipe;
  const drag = useRef(null);
  return useMemo(() => {
    if (!enabled) return {};
    const end = (e, done) => {
      const d = drag.current;
      drag.current = null;
      if (!d?.on) return;
      const el = e.currentTarget;
      el.classList.remove("swiping", "far");
      el.style.removeProperty("--swipe");
      if (done && d.far) cb.current();
    };
    return {
      onPointerDown: (e) => {
        drag.current = e.pointerType === "touch" && e.isPrimary && e.clientX > EDGE ? { x: e.clientX, y: e.clientY } : null;
      },
      onPointerMove: (e) => {
        const d = drag.current;
        if (!d) return;
        const x = e.clientX - d.x;
        const y = Math.abs(e.clientY - d.y);
        if (!d.on) {
          if (y > START || x < -START) return void (drag.current = null);
          if (x < START || x < y * 1.5) return;
          d.on = true;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          e.currentTarget.classList.add("swiping");
        }
        const far = x >= ENOUGH;
        if (far && !d.far) navigator.vibrate?.(10);
        d.far = far;
        e.currentTarget.classList.toggle("far", far);
        e.currentTarget.style.setProperty("--swipe", `${Math.max(0, Math.min(FURTHEST, x))}px`);
      },
      onPointerUp: (e) => end(e, true),
      onPointerCancel: (e) => end(e, false),
    };
  }, [enabled]);
}
