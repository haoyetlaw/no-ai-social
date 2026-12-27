import { useEffect, useState } from "react";
import { tr } from "../lib/tr";

const KEY = "time-today";
const LIMIT_KEY = "time-limit-minutes";

// The person's own day, so the count starts over at their midnight.
const today = () => new Date().toLocaleDateString("en-CA");

function read() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}");
    return v.day === today() ? v : { day: today(), seconds: 0, snoozeUntil: 0 };
  } catch {
    return { day: today(), seconds: 0, snoozeUntil: 0 };
  }
}

export function getLimit() {
  return Number(localStorage.getItem(LIMIT_KEY) || 0);
}

export function setLimit(minutes) {
  if (minutes) localStorage.setItem(LIMIT_KEY, String(minutes));
  else localStorage.removeItem(LIMIT_KEY);
}

export function minutesToday() {
  return Math.floor(read().seconds / 60);
}

/** Counts the time Human is open and visible on this device, and speaks up once the daily limit passes. */
export default function CalmTime() {
  const [note, setNote] = useState(null);
  useEffect(() => {
    const tick = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const v = read();
      v.seconds += 15;
      localStorage.setItem(KEY, JSON.stringify(v));
      const limit = getLimit();
      if (limit && v.seconds >= limit * 60 && Date.now() > (v.snoozeUntil || 0)) setNote(Math.floor(v.seconds / 60));
    }, 15000);
    return () => clearInterval(tick);
  }, []);
  if (!note) return null;
  const snooze = (minutes) => {
    const v = read();
    v.snoozeUntil = Date.now() + minutes * 60000;
    localStorage.setItem(KEY, JSON.stringify(v));
    setNote(null);
  };
  return (
    <div className="time-note" role="status">
      <div className="grow">
        <span className="hand">{tr("time check")}</span>
        <div className="small">{tr("You've spent {note} minutes on Human today. Maybe go make something?", { note })}</div>
      </div>
      <button className="btn small" onClick={() => snooze(15)}>{tr("15 more minutes")}</button>
      <button className="btn primary small" onClick={() => snooze(24 * 60)}>{tr("Got it")}</button>
    </div>
  );
}
