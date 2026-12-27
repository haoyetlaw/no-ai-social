import { Link } from "react-router-dom";
import { useTitle } from "../lib/nav";
import Icon from "../components/Icon";

/** For addresses that lead nowhere, and posts or people that are gone. */
export default function NotFound({ title = "This page isn't here", text = "The link may be broken, or the page may have been removed." }) {
  useTitle(title);
  return (
    <div className="page narrow">
      <div className="empty not-found">
        <div className="empty-icon"><Icon name="search" size={40} stroke={1.4} /></div>
        <h1>{title}</h1>
        <p className="muted">{text}</p>
        <div className="row gap center">
          <Link className="btn primary" to="/">Go home</Link>
          <Link className="btn" to="/search">Search</Link>
        </div>
      </div>
    </div>
  );
}
