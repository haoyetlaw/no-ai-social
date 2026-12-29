import { useRef, useState } from "react";
import { newKey } from "../lib/api";
import { forwardMessage } from "../lib/forward";
import { useAuth } from "../lib/auth";
import { tr } from "../lib/tr";
import ChatPicker, { chatOf } from "./ChatPicker";
import Modal from "./Modal";
import { toast } from "./PostCard";

/** Sends a message on to other chats. `preview` is what it says, in a line. */
export default function ForwardModal({ message, preview, onClose }) {
  const { user: me } = useAuth();
  const [picked, setPicked] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Chats that have it already, and the key of each try, for when a later one failed and Forward is pressed again.
  const delivered = useRef(new Set());
  const keys = useRef(new Map());
  const send = async () => {
    setBusy(true);
    setError("");
    try {
      for (const x of picked) {
        const id = await chatOf(x);
        if (delivered.current.has(id)) continue;
        if (!keys.current.has(id)) keys.current.set(id, newKey());
        await forwardMessage(me, message, id, keys.current.get(id));
        delivered.current.add(id);
      }
      toast(tr("Forwarded"));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={tr("Forward to")}
      onClose={onClose}
      footer={
        <div className="stack">
          <button type="button" className="btn primary" disabled={busy || !picked.length} onClick={send}>
            {busy ? tr("Sending…") : picked.length > 1 ? tr("Send separately to {n}", { n: picked.length }) : tr("Forward")}
          </button>
          {error && <p role="alert" className="error small">{error}</p>}
        </div>
      }
    >
      <p className="forward-preview muted small">{preview}</p>
      <ChatPicker me={me} picked={picked} onPick={setPicked} />
    </Modal>
  );
}
