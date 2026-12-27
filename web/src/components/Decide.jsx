import { useState } from "react";
import { REASON_LABEL, REASON_TEXT } from "../lib/moderation";
import Modal from "./Modal";

const DAYS = [1, 3, 7, 14, 30];
const ACTIONS = {
  warn: ["Warn", "They get a warning and can keep using Human."],
  suspend: ["Suspend", "They can sign in and read, but not post, comment, write or follow."],
  ban: ["Ban", "They're signed out everywhere and can't sign in until unbanned."],
};
const plural = (n) => (n === 1 ? "1 day" : `${n} days`);

/**
 * Warn, suspend or ban someone, with the reason they'll read. `takesDown` names the content
 * that goes with it ("this post"), if any. `onDecide` gets what the server expects:
 * { action, reason, message, days, note }.
 */
export default function Decide({ who, takesDown, reason: reported = "other", canBan, onDecide, onClose }) {
  const [action, setAction] = useState("warn");
  const [days, setDays] = useState(3);
  const [reason, setReason] = useState(reported);
  const [message, setMessage] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await onDecide({ action, reason, message: message.trim(), note: note.trim(), days: action === "suspend" ? days : undefined });
    } finally {
      setBusy(false);
    }
  };
  const told = { warn: "You got a warning", suspend: `Your account was suspended for ${plural(days)}`, ban: "Your account was banned" }[action];
  return (
    <Modal title={`Decide about ${who}`} onClose={onClose}>
      <form className="stack decide" onSubmit={submit}>
        {takesDown && <p className="muted small">This also removes {takesDown}.</p>}
        {Object.entries(ACTIONS).filter(([k]) => k !== "ban" || canBan).map(([k, [label, what]]) => (
          <label key={k} className="radio-row">
            <input type="radio" name="action" checked={action === k} onChange={() => setAction(k)} />
            <span><b>{label}</b><br /><span className="muted small">{what}</span></span>
          </label>
        ))}
        {action === "suspend" && (
          <div className="chips" role="group" aria-label="For how long">
            {DAYS.map((d) => <button key={d} type="button" className={days === d ? "chip on" : "chip"} aria-pressed={days === d} onClick={() => setDays(d)}>{plural(d)}</button>)}
          </div>
        )}
        <label>Reason
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            {Object.entries(REASON_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        <label>Message to them (optional)
          <textarea rows={2} maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)} />
        </label>
        <label>Note for the team (optional)
          <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <p className="muted small">They&apos;ll read: “{told} because of {REASON_TEXT[reason]}.” Your name isn&apos;t shown, and they can appeal once.</p>
        <button className="btn primary danger-confirm" disabled={busy}>{action === "suspend" ? `Suspend for ${plural(days)}` : ACTIONS[action][0]}</button>
      </form>
    </Modal>
  );
}
