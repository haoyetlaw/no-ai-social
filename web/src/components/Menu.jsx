import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";

/** A "…" button that opens a small list of actions. items: [{label, onClick, danger}] */
export default function Menu({ items, label = "More options", trigger, triggerClass = "icon-btn" }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => !ref.current?.contains(e.target) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const shown = items.filter(Boolean);
  if (!shown.length) return null;
  return (
    <div className="menu" ref={ref}>
      <button className={triggerClass} aria-label={label} onClick={() => setOpen(!open)}>{trigger || <Icon name="more" size={22} />}</button>
      {open && (
        <div className="menu-list">
          {shown.map((i) => (
            <button key={i.label} className={i.danger ? "menu-item danger" : "menu-item"} onClick={() => { setOpen(false); i.onClick(); }}>
              {i.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
