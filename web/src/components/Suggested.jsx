import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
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
  const why = u.mutual_count > 1 ? `Followed by ${u.followed_by} and ${u.mutual_count - 1} more` : u.followed_by ? `Followed by ${u.followed_by}` : u.bio || "Popular on Human";
  return (
    <div className={gone ? "suggest-card gone" : "suggest-card"}>
      <button className="icon-btn x" onClick={hide} aria-label={`Hide ${u.username}`}><Icon name="close" size={14} stroke={2.4} /></button>
      <Link to={`/${u.username}`} className="plain" aria-label={`${u.username}'s profile`}><Avatar user={u} size={72} /></Link>
      <Link to={`/${u.username}`} className="plain strong ellipsis" style={{ maxWidth: "100%" }}>{u.username}</Link>
      <div className="why">{why}</div>
      <button className={status === "none" ? "btn primary small" : "btn small"} onClick={follow}>
        {status === "accepted" ? "Following" : status === "pending" ? "Requested" : "Follow"}
      </button>
    </div>
  );
}

/** A sideways strip of people you might know. Renders nothing when there is nobody to suggest. */
export default function Suggested({ title = "Suggested for you" }) {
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
        <Link to="/explore" className="small">See more</Link>
      </div>
      <div className="suggest-strip">
        {list.map((u) => <Card key={u.id} u={u} onHide={hide} />)}
      </div>
    </section>
  );
}
