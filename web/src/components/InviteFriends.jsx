import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { isNative, shareOut } from "../lib/native";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import Modal from "./Modal";
import { toast } from "./PostCard";

const canShare = isNative || (typeof navigator !== "undefined" && !!navigator.share);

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
      toast("Link copied");
    } catch {
      toast("Couldn't copy. Select the link and copy it yourself.");
    }
  };
  const share = async () => {
    if (!(await shareOut({ title: "Join me on Human", text: "Join me on Human, where everything is made by people.", url: invite.url }))) copy();
  };
  const replace = async () => {
    if (!(await ask("Make a new link?", { body: "The link you've already sent will stop working.", confirm: "Make a new link" }))) return;
    load("POST").then(() => toast("New link ready"), (e) => toast(e.message));
  };
  return (
    <Modal title="Invite friends" onClose={onClose}>
      <div className="sheet invite-sheet">
        <span className="result-icon"><Icon name="users" size={28} /></span>
        <p>Send this link to a friend. When they join with it, you'll follow each other straight away.</p>
        {user?.suspended_until && <p className="strong small">Your link won't work until your suspension ends.</p>}
        {error ? <p className="error" role="alert">{error}</p> : <input readOnly aria-label="Your invite link" value={invite?.url || "Making your link…"} onFocus={(e) => e.target.select()} />}
        {canShare && <button className="btn primary wide" disabled={!invite} onClick={share}>Share link</button>}
        <button className={canShare ? "btn wide" : "btn primary wide"} disabled={!invite} onClick={copy}>Copy link</button>
        {invite?.joined > 0 && <p className="muted small">{invite.joined === 1 ? "1 person has" : `${invite.joined} people have`} joined with your link.</p>}
        <p className="muted small">Only send it to people you know. <button className="text-btn" disabled={!invite} onClick={replace}>Make a new link</button></p>
      </div>
    </Modal>
  );
}

/** A button that opens your personal invite link. */
export default function InviteFriends({ className = "btn", children = "Invite friends" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className={className} onClick={() => setOpen(true)}>{children}</button>
      {open && <InviteModal onClose={() => setOpen(false)} />}
    </>
  );
}
