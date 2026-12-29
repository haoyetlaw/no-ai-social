import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useDebounced, useOnScreen, usePaged } from "../lib/hooks";
import { tr } from "../lib/tr";
import Avatar from "./Avatar";
import LoadError from "./LoadError";
import Modal from "./Modal";
import { toast } from "./PostCard";
import { RowsSkeleton } from "./Skeleton";

const PAGE = 30; // followers, as in api/src/routes/users.rs

/** Who sees your close friends stories. Each tap is saved right away. */
export default function CloseFriends({ onClose, onCount }) {
  const { user } = useAuth();
  const [chosen, setChosen] = useState(null);
  const [mine, setMine] = useState([]); // listed first, also when they are taken off again
  const [found, setFound] = useState([]);
  const [q, setQ] = useState("");
  const [failed, setFailed] = useState("");
  const term = useDebounced(q).trim();

  useEffect(() => {
    api("/me/close-friends")
      .then((list) => {
        setChosen(new Set(list.map((u) => u.id)));
        setMine(list);
      })
      .catch((e) => setFailed(e.message));
  }, []);
  const followers = usePaged(async (offset = 0) => {
    const items = await api(`/users/${user.username}/followers?offset=${offset}`);
    return { items, next: items.length < PAGE ? null : offset + PAGE };
  }, [user.username]);
  const sentinel = useOnScreen(() => !term && chosen && followers.hasMore && followers.more());

  useEffect(() => {
    if (!term) return setFound([]);
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setFound(r.filter((u) => u.id !== user.id))).catch(() => {});
    return () => (live = false);
  }, [term, user.id]);

  useEffect(() => {
    if (chosen) onCount?.(chosen.size);
  }, [chosen, onCount]);

  const first = [...mine, ...followers.items.filter((u) => !mine.some((x) => x.id === u.id))];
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
      if (on && !first.some((x) => x.id === u.id)) setMine((old) => [u, ...old]);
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
      {chosen && !term && !first.length && !followers.loading && !followers.error && <p className="muted small">{tr("Nobody follows you yet. Search for the people you want to add.")}</p>}
      {chosen && list.map((u) => (
        <label key={u.id} className="close-row">
          <Avatar user={u} size={40} />
          <span className="grow"><span className="strong block">{u.username}</span><span className="muted small block">{u.display_name}</span></span>
          <input type="checkbox" checked={chosen.has(u.id)} onChange={() => toggle(u)} aria-label={u.username} />
        </label>
      ))}
      {chosen && !term && followers.loading && <RowsSkeleton count={2} avatar={44} />}
      {chosen && !term && followers.error && <LoadError message={followers.error} onRetry={followers.retry} />}
      <div ref={sentinel} />
    </Modal>
  );
}
