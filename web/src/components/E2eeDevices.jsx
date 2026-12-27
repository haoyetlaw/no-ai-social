import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { myDevice, resetDevice } from "../lib/e2ee";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import { BackupCard } from "./KeyBackup";

/** Devices holding a key for end-to-end encrypted chats, in Settings. */
export default function E2eeDevices() {
  const { user } = useAuth();
  const [list, setList] = useState(null);
  const [mine, setMine] = useState(null);
  const load = () => api("/e2ee/devices").then((r) => setList(r.items)).catch(() => setList([]));
  useEffect(() => {
    myDevice(user).then((d) => setMine(d?.id || null)).finally(load);
  }, [user]);
  const remove = async (d) => {
    const here = d.id === mine;
    const ok = await ask(here ? "Remove this browser's key?" : `Remove ${d.label || "this device"}?`, {
      body: here
        ? "Encrypted messages you already have here can't be read anymore, unless you have a message backup and its recovery code. A new key is made the next time you open Messages."
        : "It stops getting new encrypted messages. Messages it already has stay on it.",
      confirm: "Remove",
      danger: true,
    });
    if (!ok) return;
    await api(`/e2ee/devices/${d.id}`, { method: "DELETE" }).catch(() => {});
    if (here) await resetDevice(user);
    load();
  };
  return (
    <>
      <BackupCard />
      <h3 className="settings-sub" id="set-keys"><Icon name="e2ee" size={18} /> Encryption keys</h3>
      <p className="muted small">
        Each browser or app you use for chats has its own key. It only leaves the device locked: inside your message backup, or for a new device you approve. Remove any you don't recognise; your contacts will see that your safety number changed.
      </p>
      <div className="card list-card">
        {!list && <p className="muted">Loading…</p>}
        {list?.length === 0 && <p className="muted small">No keys yet. One is made when you open Messages.</p>}
        {list?.map((d) => (
          <div key={d.id} className="setting-row">
            <div className="session-icon" aria-hidden="true"><Icon name="key" size={18} /></div>
            <div className="grow">
              <div className="strong">{d.label || "Unknown device"} {d.id === mine && <span className="pill ok">This browser</span>}</div>
              <div className="muted small">added {timeAgo(d.created_at)} · active {timeAgo(d.last_seen_at)}{!d.active && " · paused until you use it again"}</div>
            </div>
            <button className="btn small" onClick={() => remove(d)}>Remove</button>
          </div>
        ))}
      </div>
    </>
  );
}
