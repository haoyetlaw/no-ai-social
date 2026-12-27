import { useState } from "react";
import { api } from "../lib/api";
import { uploadMedia } from "../lib/upload";
import Modal from "./Modal";

const REASONS = [
  ["ai_generated", "It looks AI-generated"],
  ["spam", "Spam"],
  ["scam", "Scam or fraud"],
  ["nudity", "Nudity or sexual content"],
  ["hate", "Hate speech or symbols"],
  ["violence", "Violence or dangerous groups"],
  ["harassment", "Bullying or harassment"],
  ["false_information", "False information"],
  ["self_harm", "Suicide or self-harm"],
  ["other", "Something else"],
];

/**
 * For an end-to-end encrypted message, which only the people in the chat can see:
 * `sharedText` is its text and `sharedFile` opens its photo, video or voice message.
 * `messageKey` opens that one message. With it the server checks for itself what was sent, so
 * nothing else needs sharing. Messages from before group encryption don't have one.
 * `before` are the messages just before it, sent only if the person ticks the box.
 */
export default function ReportModal({ targetType, targetId, onClose, sharedText, sharedFile, messageKey, before = [] }) {
  const encrypted = !!sharedText || !!sharedFile || !!messageKey;
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [details, setDetails] = useState("");
  const [share, setShare] = useState(true);
  const [around, setAround] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const media = share && !messageKey && sharedFile ? await uploadMedia(await sharedFile()) : null;
      const shown = share ? { message_key: messageKey, shared_text: sharedText || undefined, media_id: media?.id } : {};
      await api("/reports", { method: "POST", body: { target_type: targetType, target_id: targetId, reason, details, ...shown, context: around ? before : undefined } });
      setDone(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Report" onClose={onClose}>
      {done ? (
        <div className="center stack">
          <div style={{ fontSize: 40 }} aria-hidden="true">✓</div>
          <b role="status" tabIndex={-1} ref={(el) => el?.focus()}>Thanks for letting us know</b>
          <p className="muted">Our team will review it.</p>
          <button className="btn primary" onClick={onClose}>Close</button>
        </div>
      ) : (
        <div className="stack">
          <b>Why are you reporting this?</b>
          {REASONS.map(([k, label]) => (
            <label key={k} className="radio-row">
              <input type="radio" name="reason" checked={reason === k} onChange={() => setReason(k)} /> {label}
            </label>
          ))}
          {encrypted && (
            <label className="radio-row report-share">
              <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />
              <span>Include the message{sharedFile ? " and its file" : ""}. It's end-to-end encrypted, so our team can only see it if you share it. They see this message and nothing else in the chat{before.length > 0 && ", unless you tick the next box"}.</span>
            </label>
          )}
          {before.length > 0 && (
            <label className="radio-row report-share">
              <input type="checkbox" checked={around} onChange={(e) => setAround(e.target.checked)} />
              <span>Also include {before.length === 1 ? "the message" : `the ${before.length} messages`} before it, so our team can see what led to this. Photos and other files are left out.</span>
            </label>
          )}
          <textarea rows={2} aria-label="Anything else we should know? (optional)" placeholder="Anything else we should know? (optional)" value={details} onChange={(e) => setDetails(e.target.value)} maxLength={1000} />
          <button className="btn primary" disabled={!reason || busy} onClick={submit}>{busy ? "Sending…" : "Submit report"}</button>
          {error && <p role="alert" className="error">{error}</p>}
        </div>
      )}
    </Modal>
  );
}
