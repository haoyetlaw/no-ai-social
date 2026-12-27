import { useState } from "react";
import { createPortal } from "react-dom";
import { useDialog } from "../lib/layers";
import { tr } from "../lib/tr";
import { EmojiPanel } from "./Chat";
import Icon from "./Icon";

/**
 * What you can do with a message, in a sheet at the bottom of the screen. Opens by holding a
 * message on a touch screen. `actions`: [{ label, icon, onClick, danger }]
 */
export default function MessageSheet({ preview, reactions, myReaction, onReact, actions, onClose }) {
  const box = useDialog(onClose);
  const [allEmoji, setAllEmoji] = useState(false);
  const pick = (emoji) => {
    onClose();
    onReact(emoji);
  };
  return createPortal(
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal msg-sheet" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("Message options")}>
        {allEmoji ? (
          <EmojiPanel onPick={pick} onClose={() => setAllEmoji(false)} />
        ) : (
          <>
            <p className="msg-sheet-preview muted small">{preview}</p>
            <div className="msg-sheet-reactions" role="group" aria-label={tr("React")}>
              {reactions.map((e) => (
                <button key={e} type="button" className={myReaction === e ? "on" : ""} aria-label={tr("React {emoji}", { emoji: e })} aria-pressed={myReaction === e} onClick={() => pick(e)}>{e}</button>
              ))}
              <button type="button" aria-label={tr("More emoji")} onClick={() => setAllEmoji(true)}><Icon name="plus" size={18} /></button>
            </div>
            {actions.filter(Boolean).map((a) => (
              <button key={a.label} type="button" className={a.danger ? "menu-item danger" : "menu-item"} onClick={() => { onClose(); a.onClick(); }}>
                <Icon name={a.icon} size={20} /> {a.label}
              </button>
            ))}
          </>
        )}
      </div>
    </div>,
    document.body
  );
}
