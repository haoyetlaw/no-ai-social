import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import { tr } from "../lib/tr";
import Avatar from "./Avatar";
import Icon from "./Icon";

/** The chat with whoever was picked, started if there's none yet. */
export const chatOf = async (x) => (x.key.startsWith("@") ? (await api("/conversations", { method: "POST", body: { usernames: [x.key.slice(1)] } })).id : x.key);

/** Who to send something to: your latest chats, or anyone you search for. `picked`: [{ key, label, user }] */
export default function ChatPicker({ me, picked, onPick }) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState([]);
  const [chats, setChats] = useState(null);
  const term = useDebounced(q);
  useEffect(() => {
    api("/conversations").then((c) => setChats(c.slice(0, 16))).catch(() => setChats([]));
  }, []);
  useEffect(() => {
    if (!term.trim()) return setPeople([]);
    api(`/search/users?q=${encodeURIComponent(term)}`).then(setPeople).catch(() => {});
  }, [term]);

  const isPicked = (key) => picked.some((x) => x.key === key);
  const toggle = (row) => onPick(isPicked(row.key) ? picked.filter((x) => x.key !== row.key) : [...picked, row]);
  const others = (c) => c.members.filter((m) => m.id !== me.id);
  const rows = term
    ? people.filter((u) => u.id !== me.id).map((u) => ({ key: `@${u.username}`, label: u.display_name || u.username, user: u }))
    : (chats || []).map((c) => ({
        key: c.id,
        label: c.title || others(c).map((m) => m.display_name || m.username).join(", "),
        user: c.is_group ? { display_name: c.title || tr("Group") } : others(c)[0],
      }));
  // Keep people you've already ticked visible while you search for more.
  const grid = [...picked.filter((x) => !rows.some((r) => r.key === x.key)), ...rows];
  return (
    <>
      <div className="share-search">
        <Icon name="search" size={17} />
        <input placeholder={tr("Search people")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr("Search people")} />
      </div>
      <div className="share-grid">
        {grid.map((x) => (
          <button key={x.key} type="button" className={isPicked(x.key) ? "share-person on" : "share-person"} onClick={() => toggle(x)} aria-pressed={isPicked(x.key)}>
            <span className="share-person-pic">
              <Avatar user={x.user} size={56} />
              {isPicked(x.key) && <span className="share-tick"><Icon name="check" size={14} stroke={3} /></span>}
            </span>
            <span className="share-person-name">{x.label}</span>
          </button>
        ))}
        {chats === null && !term && <p className="muted small">{tr("Loading…")}</p>}
        {chats !== null && !term && grid.length === 0 && <p className="muted small share-empty">{tr("No chats yet. Search for someone to send this to.")}</p>}
        {term && term === q && rows.length === 0 && <p className="muted small share-empty">{tr("Nobody found for \"{term}\".", { term })}</p>}
      </div>
    </>
  );
}
