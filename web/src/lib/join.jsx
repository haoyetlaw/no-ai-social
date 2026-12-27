import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { hasSession } from "./api";
import Modal from "../components/Modal";
import Brand from "../components/Brand";

// Logged-out visitors can look around, but liking, commenting, following, messaging and
// posting need an account. Those actions call signedIn() first, which opens a
// "Join Human" prompt instead when nobody is logged in.

let show = null;
const RETURN_KEY = "human:return-to";

/** Opens the join prompt. `what` finishes the sentence "Join Human to …". */
export function needAccount(what = "join in") {
  show?.(what);
}

/** True when someone is logged in. Otherwise opens the join prompt and returns false. */
export function signedIn(what) {
  if (hasSession()) return true;
  needAccount(what);
  return false;
}

/** Where to go after logging in: the page the visitor was on when they chose to join. */
export function takeReturnPath() {
  const to = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  return to && to.startsWith("/") && !to.startsWith("//") ? to : "/";
}

export function rememberReturnPath(path) {
  if (path && !/^\/(login|signup)\b/.test(path)) sessionStorage.setItem(RETURN_KEY, path);
}

export function JoinHost() {
  const [what, setWhat] = useState(null);
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    show = setWhat;
    const onNeeded = (e) => setWhat(e.detail || "join in");
    window.addEventListener("account-needed", onNeeded);
    return () => {
      show = null;
      window.removeEventListener("account-needed", onNeeded);
    };
  }, []);
  if (!what) return null;
  const go = (to) => {
    rememberReturnPath(location.pathname + location.search);
    setWhat(null);
    navigate(to);
  };
  return (
    <Modal title="Join Human" onClose={() => setWhat(null)}>
      <div className="join-prompt">
        <Brand size={40} />
        <h3>Join Human to {what}</h3>
        <p className="muted">Everything here was made by a person. Make a free account to like, comment, follow people and share your own work.</p>
        <button className="btn primary wide" onClick={() => go("/signup")}>Create an account</button>
        <button className="btn wide" onClick={() => go("/login")}>Log in</button>
        <button className="btn link small muted" onClick={() => setWhat(null)}>Keep looking around</button>
      </div>
    </Modal>
  );
}
