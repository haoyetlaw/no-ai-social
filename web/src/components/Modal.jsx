import { createPortal } from "react-dom";
import { useDialog } from "../lib/layers";
import { tr } from "../lib/tr";
import Icon from "./Icon";

export default function Modal({ title, onClose, children, wide, footer, layer = "" }) {
  const box = useDialog(onClose);
  return createPortal(
    <div className={`modal-backdrop ${layer}`} onMouseDown={onClose}>
      <div className={wide ? "modal wide" : "modal"} ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <b>{title}</b>
          <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={20} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}
