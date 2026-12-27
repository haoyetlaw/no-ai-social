import { useCallback, useState } from "react";
import { api } from "../lib/api";
import { toast } from "../lib/toast";
import { tell } from "./Dialogs";

/** Which rows of a list are ticked. */
export function useSelection() {
  const [ids, setIds] = useState(() => new Set());
  const clear = useCallback(() => setIds((old) => (old.size ? new Set() : old)), []);
  const toggle = (id) =>
    setIds((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return { has: (id) => ids.has(id), toggle, set: (list) => setIds(new Set(list)), clear };
}

const MAX = 100; // what the server takes at once

/**
 * Does one thing to many rows and says how it went. `said` is what happened ("Banned"), `undo`
 * the action that reverses it and `names` turns an id into words. Resolves to the ids that
 * worked, or null when nothing was sent. Anything else in the first object goes along to the
 * server (`reason`, `days`).
 */
export async function bulk(path, { ids, action, note = "", ...more }, { said, undo, names, onDone }) {
  const done = [];
  const failed = [];
  try {
    for (let i = 0; i < ids.length; i += MAX) {
      const r = await api(path, { method: "POST", body: { ids: ids.slice(i, i + MAX), action, note, ...more } });
      done.push(...r.done);
      failed.push(...r.failed);
    }
  } catch (e) {
    toast(e.message);
    if (!done.length) return null;
  }
  onDone?.(done);
  if (done.length) {
    const back = () => bulk(path, { ids: done, action: undo }, { said: "Undone", names, onDone });
    toast(ids.length === 1 ? said : `${said}: ${done.length}`, undo && { action: "Undo", onAction: back });
  }
  if (failed.length) {
    const lines = failed.slice(0, 5).map((f) => `${names(f.id)}: ${f.error}`);
    if (failed.length > 5) lines.push(`And ${failed.length - 5} more.`);
    tell(done.length ? `${failed.length} of ${ids.length} couldn't be done` : "That couldn't be done", lines.join("\n"));
  }
  return done;
}

/**
 * Slides in at the bottom while rows are ticked. `actions`: [{ key, label, danger, hidden }],
 * `what`: ["account", "accounts"]. The note goes in the audit log with each action.
 */
export default function BulkBar({ count, total, what, actions, onAll, onClear, onAct }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  if (!count) return null;
  const act = async (key) => {
    setBusy(true);
    try {
      await onAct(key, note.trim());
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bulk-bar" role="region" aria-label="Actions for everything selected">
      <span className="bulk-count" role="status"><b>{count}</b> {count === 1 ? what[0] : what[1]}</span>
      {count < total && <button type="button" className="btn link small" onClick={onAll}>Select all {total}</button>}
      <button type="button" className="btn link small" onClick={onClear}>Clear</button>
      <input className="grow" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Note for the audit log (optional)" aria-label="Note for the audit log" />
      <span className="row gap bulk-actions">
        {actions.filter((a) => !a.hidden).map((a) => (
          <button key={a.key} type="button" className={a.danger ? "btn small danger-solid" : "btn small"} disabled={busy} onClick={() => act(a.key)}>{a.label}</button>
        ))}
      </span>
    </div>
  );
}
