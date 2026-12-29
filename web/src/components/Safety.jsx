import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { forgetLists } from "../lib/cache";
import { followEnded } from "./useFollow";
import { toast } from "../lib/toast";
import { tr } from "../lib/tr";
import Avatar from "./Avatar";
import Icon from "./Icon";
import Modal from "./Modal";

export const SAFETY_HELP = "/help/teen-safety";

/** Asks before blocking someone, and does it. `onBlocked` runs once they are. */
export function BlockModal({ user, onClose, onBlocked }) {
  const [busy, setBusy] = useState(false);
  const block = async () => {
    setBusy(true);
    try {
      await api(`/users/${user.username}/block`, { method: "POST" });
    } catch (e) {
      setBusy(false);
      return toast(e.message);
    }
    forgetLists();
    followEnded(user.username);
    toast(tr("Blocked {name}", { name: user.username }));
    onClose();
    onBlocked?.();
  };
  return (
    <Modal title={tr("Block {name}?", { name: user.username })} onClose={onClose}>
      <div className="sheet">
        <Avatar user={user} size={72} />
        <ul className="sheet-points">
          <li>{tr("They won't be able to find your profile, posts or stories.")}</li>
          <li>{tr("You'll stop following each other, and they can't message you.")}</li>
          <li>{tr("They won't be told that you blocked them.")}</li>
        </ul>
        <button className="btn danger-fill wide" onClick={block} disabled={busy}>{tr("Block")}</button>
        <button className="btn wide" onClick={onClose}>{tr("Cancel")}</button>
      </div>
    </Modal>
  );
}

/** Marks a post that under-18s and visitors don't get. */
export function AdultsOnlyMark({ p }) {
  if (!p.adults_only) return null;
  return <span className="pin-badge" title={tr("Not shown to people under 18 or without an account")}>{tr("Adults only")}</span>;
}

/** The switch for that, for the author. A moderator's decision can't be switched off. */
export function AdultsOnlySwitch({ checked, onChange, locked }) {
  return (
    <label className="row gap adults-switch">
      <span className="grow">
        {tr("Only show it to adults")}
        <span className="muted small block">{locked ? tr("A moderator decided this. You can appeal in Account status.") : tr("For nudity in art, violence or other things that aren't for people under 18. Visitors without an account won't see it either.")}</span>
      </span>
      <span className="switch"><input type="checkbox" checked={checked} disabled={locked} onChange={(e) => onChange(e.target.checked)} /><span /></span>
    </label>
  );
}

const seenKey = (user) => `human:safer:${user.id}`;

/** Tells someone under 18, once, how their account is set up. */
export function SaferCard() {
  const { user } = useAuth();
  const [open, setOpen] = useState(() => !!user?.under_18 && !localStorage.getItem(seenKey(user)));
  if (!open) return null;
  const close = () => {
    localStorage.setItem(seenKey(user), "1");
    setOpen(false);
  };
  return (
    <section className="card safer-card" aria-label={tr("Your account is set up to be safer")}>
      <Icon name="shield" size={24} />
      <div className="grow stack-tight">
        <b>{tr("Your account is set up to be safer")}</b>
        <span className="muted small">{tr("Because you're under 18, only followers you accept see your posts, and only people you follow can start a chat with you or call you. Nobody is told your age.")}</span>
        <div className="row gap wrap">
          <Link className="btn small" to={SAFETY_HELP}>{tr("How to stay safe")}</Link>
          <button className="btn small primary" onClick={close}>{tr("Got it")}</button>
        </div>
      </div>
    </section>
  );
}
