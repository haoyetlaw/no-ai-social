import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useDebounced } from "../lib/hooks";
import { tr } from "../lib/tr";
import Avatar from "./Avatar";
import Modal from "./Modal";
import { toast } from "./PostCard";
import { RowsSkeleton } from "./Skeleton";

/** Who sees your close friends stories. Each tap is saved right away. */
export default function CloseFriends({ onClose, onCount }) {
  const { user } = useAuth();
  const [chosen, setChosen] = useState(null);
  const [first, setFirst] = useState([]); // who is listed before anything is searched
  const [found, setFound] = useState([]);
  const [q, setQ] = useState("");
  const [failed, setFailed] = useState("");
  const term = useDebounced(q).trim();

  useEffect(() => {
    Promise.all([api("/me/close-friends"), api(`/users/${user.username}/followers`)])
      .then(([mine, followers]) => {
        setChosen(new Set(mine.map((u) => u.id)));
        const on = new Set(mine.map((u) => u.id));
        setFirst([...mine, ...followers.filter((u) => !on.has(u.id))]);
      })
      .catch((e) => setFailed(e.message));
  }, [user.username]);

  useEffect(() => {
    if (!term) return setFound([]);
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setFound(r.filter((u) => u.id !== user.id))).catch(() => {});
    return () => (live = false);
  }, [term, user.id]);

  useEffect(() => {
    if (chosen) onCount?.(chosen.size);
  }, [chosen, onCount]);

  const put = (id, on) =>
    setChosen((old) => {
      const next = new Set(old);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const toggle = async (u) => {
    const on = !chosen.has(u.id);
    put(u.id, on);
    try {
      await api("/me/close-friends", { method: "PATCH", body: on ? { add: [u.id] } : { remove: [u.id] } });
      // Someone found by searching stays in the list once the search is cleared.
      if (on) setFirst((old) => (old.some((x) => x.id === u.id) ? old : [u, ...old]));
    } catch (e) {
      put(u.id, !on);
      toast(e.message);
    }
  };
  const list = term ? found : first;
  return (
    <Modal title={tr("Close friends")} onClose={onClose} layer="over-create" footer={<button className="btn primary wide" onClick={onClose}>{tr("Done")}</button>}>
      <p className="muted small close-why">{tr("Only you see this list. Nobody is told when you add them or take them off.")}</p>
      <input type="search" aria-label={tr("Search people")} placeholder={tr("Search people")} value={q} onChange={(e) => setQ(e.target.value)} />
      {failed && <p role="alert" className="error small">{failed}</p>}
      {!chosen && !failed && <RowsSkeleton count={4} avatar={44} />}
      {chosen && !term && !first.length && <p className="muted small">{tr("Nobody follows you yet. Search for the people you want to add.")}</p>}
      {chosen && list.map((u) => (
        <label key={u.id} className="close-row">
          <Avatar user={u} size={40} />
          <span className="grow"><span className="strong block">{u.username}</span><span className="muted small block">{u.display_name}</span></span>
          <input type="checkbox" checked={chosen.has(u.id)} onChange={() => toggle(u)} aria-label={u.username} />
        </label>
      ))}
    </Modal>
  );
}
