import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { tr, trn } from "../lib/tr";
import Avatar from "./Avatar";
import Icon from "./Icon";
import Modal from "./Modal";
import UserRow from "./UserRow";

/**
 * Met in person: show your code to the person next to you and they type it,
 * or type theirs. Codes last 5 minutes and work once.
 */
export function MeetModal({ onClose, onMet }) {
  const [mine, setMine] = useState(null);
  const [left, setLeft] = useState(0);
  const [theirs, setTheirs] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [met, setMet] = useState(null);
  const until = useRef(0);
  const fresh = () => {
    api("/me/meet-code", { method: "POST" }).then((r) => {
      until.current = Date.now() + r.expires_in * 1000;
      setMine(r.code);
      setLeft(r.expires_in);
    }).catch((e) => setError(e.message));
  };
  useEffect(fresh, []);
  useEffect(() => {
    const t = setInterval(() => setLeft(Math.max(0, Math.round((until.current - Date.now()) / 1000))), 1000);
    return () => clearInterval(t);
  }, []);
  const send = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api("/meet", { method: "POST", body: { code: theirs } });
      setMet(r);
      onMet?.(r);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (met) {
    return (
      <Modal title={tr("Met in person")} onClose={onClose}>
        <div className="met-done">
          <Avatar user={met.user} size={72} />
          <h3>{met.new ? tr("You met {name}", { name: met.user.username }) : tr("You'd already met {name}", { name: met.user.username })}</h3>
          <p className="muted small">{tr("It shows on both your profiles, as a sign you're real people who've stood in the same place.")}</p>
          <Link className="btn primary" to={`/${met.user.username}`} onClick={onClose}>{tr("See their profile")}</Link>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={tr("Met in person")} onClose={onClose}>
      <div className="meet">
        <p className="small">{tr("When you're with someone, swap codes. One of you shows a code, the other types it. It only works face to face, so it's a strong sign you're both real.")}</p>
        <div className="meet-code-box">
          <span className="muted tiny">{tr("Your code")}</span>
          <div className="meet-code" aria-label={tr("Your code")}>{mine ? mine.split("").map((ch, i) => <span key={i}>{ch}</span>) : "······"}</div>
          {left > 0 ? <span className="muted tiny">{tr("Works once, for {m}:{s}", { m: Math.floor(left / 60), s: String(left % 60).padStart(2, "0") })}</span> : <button className="btn link small" onClick={fresh}>{tr("Get a new code")}</button>}
        </div>
        <div className="meet-or"><span>{tr("or type theirs")}</span></div>
        <div className="row gap">
          <input
            className="meet-input" value={theirs} maxLength={9} placeholder="ABC123" aria-label={tr("Their code")} autoCapitalize="characters"
            onChange={(e) => setTheirs(e.target.value.toUpperCase())} onKeyDown={(e) => e.key === "Enter" && theirs.trim().length >= 6 && send()}
          />
          <button className="btn primary" disabled={busy || theirs.replace(/[^A-Za-z0-9]/g, "").length !== 6} onClick={send}>{tr("Confirm")}</button>
        </div>
        {error && <p role="alert" className="error small">{error}</p>}
      </div>
    </Modal>
  );
}

/** "Met in person by 4 people" on a profile. */
export function MetLine({ p, onOpen }) {
  if (!p.met_count) return null;
  return (
    <button className="met-line btn link" onClick={onOpen}>
      <Icon name="handshake" size={15} />
      {p.met_by_me ? trn(p.met_count, "Met in person by {n} person, including you", "Met in person by {n} people, including you") : trn(p.met_count, "Met in person by {n} person", "Met in person by {n} people")}
    </button>
  );
}

export function MetList({ username, onClose }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    api(`/users/${username}/met`).then(setList).catch(() => setList([]));
  }, [username]);
  return (
    <Modal title={tr("Met in person")} onClose={onClose}>
      {!list && <p className="muted">{tr("Loading…")}</p>}
      {list?.length === 0 && <p className="muted">{tr("Nobody yet.")}</p>}
      {list?.map((u) => <UserRow key={u.id} user={u} onClick={onClose} />)}
    </Modal>
  );
}
