import { tr } from "../lib/tr";
import Modal from "./Modal";

const HOURS = [
  [1, tr("For 1 hour")],
  [8, tr("For 8 hours")],
  [24 * 7, tr("For 1 week")],
  [null, tr("Until I turn it back on")],
];

/** How long to mute a chat for. `onMute` gets the change for PUT /conversations/{id}/prefs. */
export default function MuteModal({ title, onMute, onClose }) {
  return (
    <Modal title={tr("Mute {title}", { title })} onClose={onClose}>
      <p className="muted small">{tr("It won't notify you or count toward your badge. Nobody else can tell.")}</p>
      <div className="mute-choices">
        {HOURS.map(([hours, label]) => (
          <button key={label} type="button" className="menu-item" onClick={() => { onClose(); onMute({ muted: true, ...(hours && { mute_minutes: hours * 60 }) }); }}>{label}</button>
        ))}
      </div>
    </Modal>
  );
}
