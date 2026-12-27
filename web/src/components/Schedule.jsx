import { useState } from "react";
import { api } from "../lib/api";
import { whenText } from "../lib/format";
import { tr } from "../lib/tr";
import { toast } from "../lib/toast";
import Modal from "./Modal";

const DAY = 86400000;

/** A time as the date and time field wants it: "2027-01-05T18:00", on this device's clock. */
const forField = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
/** This time tomorrow, on the hour. */
const tomorrow = () => forField(new Date(Math.ceil((Date.now() + DAY) / 3600000) * 3600000));

export const toIso = (field) => new Date(field).toISOString();

function TimeField({ value, onChange }) {
  return (
    <label className="cr-field">
      <span>{tr("Day and time")}</span>
      <input type="datetime-local" required value={value} min={forField(new Date())} max={forField(new Date(Date.now() + 365 * DAY))} onChange={(e) => onChange(e.target.value)} />
      <small className="muted">{tr("On this device's clock")}</small>
    </label>
  );
}

/** While making a post: now, or a day and time. `value` is "" for now. */
export function WhenPicker({ value, onChange }) {
  const [later, setLater] = useState(!!value);
  const pick = (on) => {
    setLater(on);
    onChange(on ? tomorrow() : "");
  };
  return (
    <>
      <div className="row gap when-pick" role="radiogroup" aria-label={tr("When to post")}>
        <label className={later ? "choice" : "choice on"}><input type="radio" name="when" checked={!later} onChange={() => pick(false)} /> {tr("Now")}</label>
        <label className={later ? "choice on" : "choice"}><input type="radio" name="when" checked={later} onChange={() => pick(true)} /> {tr("Later")}</label>
      </div>
      {later && (
        <>
          <TimeField value={value} onChange={onChange} />
          <p className="muted tiny">{tr("Until then only you can see it, in Drafts on your profile.")}</p>
        </>
      )}
    </>
  );
}

/** For a draft that's already saved: pick its time, or change it. */
export function ScheduleModal({ p, onClose, onSaved }) {
  const [value, setValue] = useState(() => (p.publish_at ? forField(new Date(p.publish_at)) : tomorrow()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (publish_at) => {
    setBusy(true);
    setError("");
    try {
      const next = await api(`/posts/${p.id}/schedule`, publish_at ? { method: "POST", body: { publish_at } } : { method: "DELETE" });
      onSaved(next);
      toast(publish_at ? tr("Scheduled for {when}", { when: whenText(publish_at) }) : tr("Kept as a draft"));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={p.publish_at ? tr("Change the time") : tr("Schedule this post")}
      onClose={onClose}
      footer={
        <div className="row gap">
          {p.publish_at && <button className="btn" disabled={busy} onClick={() => send(null)}>{tr("Keep as a draft")}</button>}
          <span className="grow" />
          <button className="btn primary" disabled={busy || !value} onClick={() => send(toIso(value))}>{tr("Schedule|verb")}</button>
        </div>
      }
    >
      <TimeField value={value} onChange={setValue} />
      {error && <p role="alert" className="error small">{error}</p>}
    </Modal>
  );
}
