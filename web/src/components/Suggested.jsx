import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { tr } from "../lib/tr";
import Avatar from "./Avatar";
import Icon from "./Icon";
import { toast } from "./PostCard";

const HIDDEN_KEY = "hidden-suggestions";
const hidden = () => {
  try {
    return JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]");
  } catch {
    return [];
  }
};

function Card({ u, onHide }) {
  const [status, setStatus] = useState("none");
  const [gone, setGone] = useState(false);
  const follow = async () => {
    try {
      const r = await api(`/users/${u.username}/follow`, { method: status === "none" ? "POST" : "DELETE" });
      setStatus(r.follow_status);
    } catch (e) {
      toast(e.message);
    }
  };
  const hide = () => {
    setGone(true);
    setTimeout(() => onHide(u.id), 250);
  };
  const why = u.mutual_count > 1 ? tr("Followed by {followed_by} and {n} more", { followed_by: u.followed_by, n: u.mutual_count - 1 }) : u.followed_by ? tr("Followed by {followed_by}", { followed_by: u.followed_by }) : u.bio || tr("Popular on Human");
  return (
    <div className={gone ? "suggest-card gone" : "suggest-card"}>
      <button className="icon-btn x" onClick={hide} aria-label={tr("Hide {name}", { name: u.username })}><Icon name="close" size={14} stroke={2.4} /></button>
      <Link to={`/${u.username}`} className="plain" aria-label={tr("{name}'s profile", { name: u.username })}><Avatar user={u} size={72} /></Link>
      <Link to={`/${u.username}`} className="plain strong ellipsis" style={{ maxWidth: "100%" }}>{u.username}</Link>
      <div className="why">{why}</div>
      <button className={status === "none" ? "btn primary small" : "btn small"} onClick={follow}>
        {status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : tr("Follow")}
      </button>
    </div>
  );
}

/** A sideways strip of people you might know. Renders nothing when there is nobody to suggest. */
export default function Suggested({ title = tr("Suggested for you") }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    api("/me/suggestions")
      .then((r) => setList(r.filter((u) => !hidden().includes(u.id))))
      .catch(() => setList([]));
  }, []);
  if (!list?.length) return null;
  const hide = (id) => {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden(), id].slice(-200)));
    setList(list.filter((u) => u.id !== id));
  };
  return (
    <section className="suggest-block" aria-label={title}>
      <div className="suggest-head">
        <h2>{title}</h2>
        <Link to="/explore" className="small">{tr("See more")}</Link>
      </div>
      <div className="suggest-strip">
        {list.map((u) => <Card key={u.id} u={u} onHide={hide} />)}
      </div>
    </section>
  );
}
