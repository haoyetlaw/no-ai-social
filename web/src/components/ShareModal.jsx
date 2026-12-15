import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import { useAuth } from "../lib/auth";
import Avatar from "./Avatar";
import Modal from "./Modal";

export default function ShareModal({ post, onClose, onShared }) {
  const { user: me } = useAuth();
  const [q, setQ] = useState("");
  const [people, setPeople] = useState([]);
  const [chats, setChats] = useState([]);
  const [picked, setPicked] = useState([]);
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const term = useDebounced(q);

  useEffect(() => {
    api("/conversations").then((c) => setChats(c.slice(0, 12))).catch(() => {});
  }, []);
  useEffect(() => {
    if (!term.trim()) return setPeople([]);
    api(`/search/users?q=${encodeURIComponent(term)}`).then(setPeople).catch(() => {});
  }, [term]);

  const toggle = (key) => setPicked((p) => (p.includes(key) ? p.filter((x) => x !== key) : [...p, key]));
  const link = `${location.origin}/p/${post.id}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setMsg("Link copied");
    } catch {
      setMsg(link);
    }
    const r = await api(`/posts/${post.id}/share`, { method: "POST", body: { method: "link" } }).catch(() => null);
    r && onShared?.(r.share_count);
  };

  const send = async () => {
    setBusy(true);
    try {
      const usernames = picked.filter((k) => k.startsWith("@")).map((k) => k.slice(1));
      const conversation_ids = picked.filter((k) => !k.startsWith("@"));
      const r = await api(`/posts/${post.id}/share`, { method: "POST", body: { method: "dm", usernames, conversation_ids, note } });
      onShared?.(r.share_count);
      onClose();
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const others = (c) => c.members.filter((m) => m.id !== me.id);
  const rows = term
    ? people.filter((u) => u.id !== me.id).map((u) => ({ key: `@${u.username}`, label: u.username, sub: u.display_name, user: u }))
    : chats.map((c) => ({
        key: c.id,
        label: c.title || others(c).map((m) => m.username).join(", "),
        sub: c.is_group ? `${c.members.length} people` : others(c)[0]?.display_name,
        user: c.is_group ? { display_name: c.title || "Group" } : others(c)[0],
      }));

  return (
    <Modal
      title="Share"
      onClose={onClose}
      footer={
        <div className="stack">
          {picked.length > 0 && <input placeholder="Write a message…" value={note} onChange={(e) => setNote(e.target.value)} />}
          <div className="row gap">
            <button className="btn" onClick={copy}>🔗 Copy link</button>
            <button className="btn primary grow" disabled={!picked.length || busy} onClick={send}>Send{picked.length > 1 ? ` to ${picked.length}` : ""}</button>
          </div>
          {msg && <p className="muted small">{msg}</p>}
        </div>
      }
    >
      <input placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="share-list">
        {rows.map((x) => (
          <label key={x.key} className="share-row">
            <Avatar user={x.user} size={40} />
            <div className="grow"><div className="strong">{x.label}</div><div className="muted small">{x.sub}</div></div>
            <input type="checkbox" checked={picked.includes(x.key)} onChange={() => toggle(x.key)} />
          </label>
        ))}
        {!term && chats.length === 0 && <p className="muted small">Search for someone to send this to.</p>}
      </div>
    </Modal>
  );
}
