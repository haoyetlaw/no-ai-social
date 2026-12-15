import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon";

const GAP = 6;
const EDGE = 8;

/**
 * A "…" button that opens a small list of actions. items: [{label, onClick, danger, icon}]
 *
 * The list is drawn on top of the page (not inside the button's card), so a card that hides
 * its overflow can't cut it off. It opens below the button, or above when there isn't room,
 * and always stays inside the screen.
 */
export default function Menu({ items, label = "More options", trigger, triggerClass = "icon-btn" }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const ref = useRef(null);
  const list = useRef(null);

  useEffect(() => {
    if (!open) return;
    const inside = (e) => ref.current?.contains(e.target) || list.current?.contains(e.target);
    const close = (e) => !inside(e) && setOpen(false);
    const scrolled = (e) => !list.current?.contains(e.target) && setOpen(false);
    const key = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", scrolled);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", key);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", scrolled);
    };
  }, [open]);

  // Measure the list once it's drawn, then place it next to the button.
  useLayoutEffect(() => {
    if (!open) return setPos(null);
    const b = ref.current?.getBoundingClientRect();
    const l = list.current;
    if (!b || !l) return;
    const w = l.offsetWidth;
    const h = l.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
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
  }, [open]);

  const shown = items.filter(Boolean);
  if (!shown.length) return null;
  return (
    <div className="menu" ref={ref}>
      <button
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
            style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { top: 0, left: 0, visibility: "hidden" }}
            onClick={(e) => e.stopPropagation()}
          >
            {shown.map((i) => (
              <button
                key={i.label}
                role="menuitem"
                className={i.danger ? "menu-item danger" : "menu-item"}
                onClick={() => { setOpen(false); i.onClick(); }}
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
