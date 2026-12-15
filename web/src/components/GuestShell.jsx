import { Link, Outlet } from "react-router-dom";
import Brand from "./Brand";

/** A light frame for Help and Contact support when nobody is signed in. */
export default function GuestShell() {
  return (
    <div className="guest-shell">
      <header className="guest-top">
        <Link to="/" className="plain" aria-label="Human home"><Brand size={26} /></Link>
        <span className="grow" />
        <Link className="btn small" to="/login">Log in</Link>
        <Link className="btn primary small" to="/signup">Sign up</Link>
      </header>
      <main className="guest-main">
        <Outlet />
      </main>
    </div>
  );
}
