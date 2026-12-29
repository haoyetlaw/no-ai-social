import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscape } from "../lib/layers";
import { tr } from "../lib/tr";
import Icon from "./Icon";

const GAP = 6;
const EDGE = 8;

/**
 * A "…" button that opens a small list of actions. items: [{label, onClick, danger, icon}]
 *
 * The list is drawn on top of the page (not inside the button's card), so a card that hides
 * its overflow can't cut it off. It opens below the button, or above when there isn't room,
 * and always stays inside the screen. It keeps to its button when the page scrolls or something
 * loads above, and closes once the button is off the screen. onToggle hears whether it's open.
 */
export default function Menu({ items, label = tr("More options"), trigger, triggerClass = "icon-btn", onToggle }) {
  const [open, setOpen] = useState(false);
  const told = useRef(onToggle);
  told.current = onToggle;
  useEffect(() => {
    if (!open) return;
    told.current?.(true);
    return () => told.current?.(false);
  }, [open]);
  const [pos, setPos] = useState(null);
  const ref = useRef(null);
  const list = useRef(null);

  useEffect(() => {
    if (!open) return;
    const inside = (e) => ref.current?.contains(e.target) || list.current?.contains(e.target);
    const close = (e) => !inside(e) && setOpen(false);
    const resized = () => setOpen(false);
    document.addEventListener("pointerdown", close);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", resized);
    };
  }, [open]);

  const button = useRef(null);
  const closeAndReturn = () => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  useEscape(closeAndReturn, open);

  // Once it's placed, the keyboard moves into the list.
  const placed = !!pos;
  useEffect(() => {
    if (open && placed) list.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [open, placed]);
  const onKeys = (e) => {
    if (e.key === "Tab") return closeAndReturn();
    const all = [...list.current.querySelectorAll('[role="menuitem"]')];
    const at = all.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all[(to + all.length) % all.length]?.focus();
  };

  // Measure the list once it's drawn and place it next to the button, then keep it there for as long as it's open.
  useLayoutEffect(() => {
    if (!open) return setPos(null);
    let last = null;
    let next;
    const place = () => {
      next = requestAnimationFrame(place);
      const b = ref.current?.getBoundingClientRect();
      const l = list.current;
      if (!b || !l || (last && last.top === b.top && last.right === b.right)) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (last && (b.bottom <= 0 || b.top >= vh || b.right <= 0 || b.left >= vw)) return setOpen(false);
      last = b;
      const w = l.offsetWidth;
      const h = l.offsetHeight;
      const below = vh - b.bottom - GAP - EDGE;
      const above = b.top - GAP - EDGE;
      const up = h > below && above > below;
      let top = up ? b.top - GAP - h : b.bottom + GAP;
      top = Math.max(EDGE, Math.min(top, vh - EDGE - h));
      // Line the list's right edge up with the button's; flip to its left edge if that runs off screen.
      let left = b.right - w;
      if (left < EDGE) left = b.left;
      left = Math.max(EDGE, Math.min(left, vw - EDGE - w));
      setPos({ top, left, up, maxHeight: vh - 2 * EDGE });
    };
    place();
    return () => cancelAnimationFrame(next);
  }, [open]);

  const shown = items.filter(Boolean);
  if (!shown.length) return null;
  return (
    <div className="menu" ref={ref}>
      <button
        ref={button}
        className={triggerClass}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
      >
        {trigger || <Icon name="more" size={22} />}
      </button>
      {open &&
        createPortal(
          <div
            className={pos?.up ? "menu-list floating up" : "menu-list floating"}
            role="menu"
            ref={list}
            style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { top: 0, left: 0, opacity: 0 }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={onKeys}
          >
            {shown.map((i) => (
              <button
                key={i.label}
                role="menuitem"
                className={i.danger ? "menu-item danger" : "menu-item"}
                onClick={() => { closeAndReturn(); i.onClick(); }}
              >
                {i.icon && <Icon name={i.icon} size={18} />}
                <span>{i.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
