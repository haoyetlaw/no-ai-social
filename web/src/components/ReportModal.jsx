import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { uploadMedia } from "../lib/upload";
import { useAuth } from "../lib/auth";
import { tr, trn } from "../lib/tr";
import Modal from "./Modal";
import { BlockModal, SAFETY_HELP } from "./Safety";

const REASONS = [
  ["ai_generated", tr("It looks AI-generated")],
  ["spam", tr("Spam")],
  ["scam", tr("Scam or fraud")],
  ["nudity", tr("Nudity or sexual content")],
  ["hate", tr("Hate speech or symbols")],
  ["violence", tr("Violence or dangerous groups")],
  ["harassment", tr("Bullying or harassment")],
  ["minor_safety", tr("Harm to someone under 18")],
  ["false_information", tr("False information")],
  ["self_harm", tr("Suicide or self-harm")],
  ["other", tr("Something else")],
];

/**
 * For an end-to-end encrypted message, which only the people in the chat can see:
 * `sharedText` is its text and `sharedFile` opens its photo, video or voice message.
 * `messageKey` opens that one message. With it the server checks for itself what was sent, so
 * nothing else needs sharing. Messages from before group encryption don't have one.
 * `who` made it, so they can be blocked right after.
 * `before` are the messages just before it, sent only if the person ticks the box.
 */
export default function ReportModal({ targetType, targetId, onClose, who, sharedText, sharedFile, messageKey, before = [] }) {
  const { user } = useAuth();
  const [blocking, setBlocking] = useState(false);
  const canBlock = who && who.id !== user?.id;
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
      await api("/reports", { method: "POST", once: true, body: { target_type: targetType, target_id: targetId, reason, details, ...shown, context: around ? before : undefined } });
      setDone(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (blocking) return <BlockModal user={who} onClose={onClose} />;
  return (
    <Modal title={tr("Report")} onClose={onClose}>
      {done ? (
        <div className="center stack">
          <div style={{ fontSize: 40 }} aria-hidden="true">✓</div>
          <b role="status" tabIndex={-1} ref={(el) => el?.focus()}>{tr("Thanks for letting us know")}</b>
          <p className="muted">{tr("Our team will review it.")}</p>
          {(reason === "self_harm" || reason === "minor_safety") && (
            <p className="text-links">{tr("If someone is in danger now, call your local emergency number. <a>Free helplines and advice</a>", { a: (c) => <Link to={SAFETY_HELP} onClick={onClose}>{c}</Link> })}</p>
          )}
          {canBlock && <button className="btn" onClick={() => setBlocking(true)}>{tr("Block {name}", { name: who.username })}</button>}
          <button className="btn primary" onClick={onClose}>{tr("Close")}</button>
        </div>
      ) : (
        <div className="stack">
          <b>{tr("Why are you reporting this?")}</b>
          {REASONS.map(([k, label]) => (
            <label key={k} className="radio-row">
              <input type="radio" name="reason" checked={reason === k} onChange={() => setReason(k)} /> {label}
            </label>
          ))}
          {encrypted && (
            <label className="radio-row report-share">
              <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />
              <span>{sharedFile ? tr("Include the message and its file.") : tr("Include the message.")}{" "}
                {tr("It's end-to-end encrypted, so our team can only see it if you share it.")}{" "}
                {before.length > 0 ? tr("They see this message and nothing else in the chat, unless you tick the next box.") : tr("They see this message and nothing else in the chat.")}</span>
            </label>
          )}
          {before.length > 0 && (
            <label className="radio-row report-share">
              <input type="checkbox" checked={around} onChange={(e) => setAround(e.target.checked)} />
              <span>{trn(before.length, "Also include the message before it, so our team can see what led to this. Photos and other files are left out.", "Also include the {n} messages before it, so our team can see what led to this. Photos and other files are left out.")}</span>
            </label>
          )}
          <textarea rows={2} aria-label={tr("Anything else we should know? (optional)")} placeholder={tr("Anything else we should know? (optional)")} value={details} onChange={(e) => setDetails(e.target.value)} maxLength={1000} />
          <button className="btn primary" disabled={!reason || busy} onClick={submit}>{busy ? tr("Sending…") : tr("Submit report")}</button>
          {error && <p role="alert" className="error">{error}</p>}
        </div>
      )}
    </Modal>
  );
}
