import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { isNative, shareOut } from "../lib/native";
import { tr, trn } from "../lib/tr";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import Modal from "./Modal";
import { toast } from "./PostCard";

const canShare = isNative || (typeof navigator !== "undefined" && !!navigator.share);

/** What the link does depends on your settings (OPEN in api/src/routes/invites.rs). */
function whatHappens(user, invite) {
  if (!invite) return tr("Send this link to a friend.");
  if (invite.mutual) return tr("Send this link to a friend. When they join with it, you'll follow each other straight away.");
  if (user?.is_private) return tr("Send this link to a friend. When they join with it, they'll ask to follow you, and you decide in Notifications.");
  return tr("Send this link to a friend. When they join with it, they'll follow you. Following them back is up to you.");
}

function InviteModal({ onClose }) {
  const { user } = useAuth();
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState("");
  const load = (method) =>
    api("/me/invite", { method }).then((r) => {
      setInvite(r);
      setError("");
    });
  useEffect(() => {
    load("GET").catch((e) => setError(e.message));
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(invite.url);
      toast(tr("Link copied"));
    } catch {
      toast(tr("Couldn't copy. Select the link and copy it yourself."));
    }
  };
  const share = async () => {
    if (!(await shareOut({ title: tr("Join me on Human"), text: tr("Join me on Human, where everything is made by people."), url: invite.url }))) copy();
  };
  const replace = async () => {
    if (!(await ask(tr("Make a new link?"), { body: tr("The link you've already sent will stop working."), confirm: tr("Make a new link") }))) return;
    load("POST").then(() => toast(tr("New link ready")), (e) => toast(e.message));
  };
  return (
    <Modal title={tr("Invite friends")} onClose={onClose}>
      <div className="sheet invite-sheet">
        <span className="result-icon"><Icon name="users" size={28} /></span>
        <p>{whatHappens(user, invite)}</p>
        {user?.suspended_until && <p className="strong small">{tr("Your link won't work until your suspension ends.")}</p>}
        {error ? <p className="error" role="alert">{error}</p> : <input readOnly aria-label={tr("Your invite link")} value={invite?.url || tr("Making your link…")} onFocus={(e) => e.target.select()} />}
        {canShare && <button className="btn primary wide" disabled={!invite} onClick={share}>{tr("Share link")}</button>}
        <button className={canShare ? "btn wide" : "btn primary wide"} disabled={!invite} onClick={copy}>{tr("Copy link")}</button>
        {invite?.joined > 0 && <p className="muted small">{trn(invite.joined, "{n} person has joined with your link.", "{n} people have joined with your link.")}</p>}
        <p className="muted small">{tr("Only send it to people you know.")} <button className="text-btn" disabled={!invite} onClick={replace}>{tr("Make a new link")}</button></p>
      </div>
    </Modal>
  );
}

/** A button that opens your personal invite link. */
export default function InviteFriends({ className = "btn", children = tr("Invite friends") }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} onClick={() => setOpen(true)}>{children}</button>
      {open && <InviteModal onClose={() => setOpen(false)} />}
    </>
  );
}
