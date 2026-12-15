import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// In-app replacements for window.confirm and window.alert.
let push = null;
const queue = [];

/**
 * Ask a yes/no question in an in-app popup. Resolves true when confirmed.
 * ask("Delete this post?", { body, confirm: "Delete", danger: true })
 */
export function ask(title, { body = "", confirm = "OK", cancel = "Cancel", danger = false } = {}) {
  return new Promise((resolve) => {
    const d = { title, body, confirm, cancel, danger, resolve };
    if (push) push(d);
    else queue.push(d);
  });
}

/** Tell the person something in an in-app popup with a single button. */
export function tell(title, body = "") {
  return ask(title, { body, confirm: "OK", cancel: null });
}

export function DialogHost() {
  const [list, setList] = useState([]);
  useEffect(() => {
    push = (d) => setList((l) => [...l, d]);
    if (queue.length) setList(queue.splice(0));
    return () => { push = null; };
  }, []);
  const d = list[0];
  const okRef = useRef(null);
  useEffect(() => { okRef.current?.focus(); }, [d]);
  if (!d) return null;
  const close = (v) => { d.resolve(v); setList((l) => l.slice(1)); };
  return createPortal(
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(false)} onKeyDown={(e) => e.key === "Escape" && close(false)}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
        <h2 id="dialog-title">{d.title}</h2>
        {d.body && <p>{d.body}</p>}
        <div className="dialog-actions">
          {d.cancel && <button className="btn" onClick={() => close(false)}>{d.cancel}</button>}
          <button ref={okRef} className={d.danger ? "btn primary danger-confirm" : "btn primary"} onClick={() => close(true)}>{d.confirm}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
