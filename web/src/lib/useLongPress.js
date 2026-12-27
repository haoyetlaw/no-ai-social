import { useEffect, useMemo, useRef } from "react";

const HOLD_MS = 420;
const SLOP = 10; // a finger is never perfectly still

/**
 * Letting go after a hold isn't a tap, neither on the photo or link that was held nor on
 * whatever onHold opened under the finger.
 */
function ignoreRelease() {
  const swallow = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const released = () => {
    window.removeEventListener("pointerup", released, true);
    window.removeEventListener("pointercancel", released, true);
    // The click comes right after the finger lifts.
    setTimeout(() => window.removeEventListener("click", swallow, true), 60);
  };
  window.addEventListener("click", swallow, true);
  window.addEventListener("pointerup", released, true);
  window.addEventListener("pointercancel", released, true);
}

/**
 * Calls onHold when a finger rests on the element. Spread the returned handlers on it.
 * Mice are left alone: they have hover buttons and a right-click of their own.
 */
export function useLongPress(onHold, enabled = true) {
  const cb = useRef(onHold);
  cb.current = onHold;
  const press = useRef({});
  useEffect(() => () => clearTimeout(press.current.timer), []);
  return useMemo(() => {
    if (!enabled) return {};
    const cancel = () => clearTimeout(press.current.timer);
    return {
      onPointerDown: (e) => {
        cancel();
        press.current = { x: e.clientX, y: e.clientY, touch: e.pointerType === "touch" };
        // A second finger means zooming, not holding.
        if (!press.current.touch || !e.isPrimary) return;
        press.current.timer = setTimeout(() => {
          ignoreRelease();
          navigator.vibrate?.(10);
          cb.current();
        }, HOLD_MS);
      },
      onPointerMove: (e) => {
        if (Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > SLOP) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel, // the browser took over, to scroll
      // Android's own menu for links and photos would open on top.
      onContextMenu: (e) => press.current.touch && e.preventDefault(),
    };
  }, [enabled]);
}
