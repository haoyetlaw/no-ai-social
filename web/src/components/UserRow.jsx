import { Link } from "react-router-dom";
import Avatar from "./Avatar";
import Icon from "./Icon";
import HumanBadge from "./HumanBadge";
import { tr } from "../lib/tr";

export default function UserRow({ user, children, onClick }) {
  return (
    <div className="user-row">
      <Link to={`/${user.username}`} className="user-row-link" onClick={onClick}>
        <Avatar user={user} size={44} />
        <div>
          <div className="strong">
            {user.username}<HumanBadge user={user} size={14} /> {user.is_private && <span title={tr("Private account")} className="lock"><Icon name="lock" size={13} stroke={2} /></span>}
          </div>
          <div className="muted">{user.display_name}</div>
        </div>
      </Link>
      <div className="user-row-actions">{children}</div>
    </div>
  );
}
