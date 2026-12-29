import { useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { useAuth } from "../lib/auth";
import { sendMessage } from "../lib/chat";
import { isNative, shareOut } from "../lib/native";
import { tr } from "../lib/tr";
import ChatPicker, { chatOf } from "./ChatPicker";
import Icon from "./Icon";
import Modal from "./Modal";

/** What the post looks like in the share sheet: a small picture (if any) and its first words. */
function Preview({ post }) {
  const m = post.media?.[0];
  const words = post.title || post.caption || "";
  return (
    <div className="share-preview">
      {m && <img src={m.thumb_url || m.url} alt="" />}
      <div className="grow">
        <div className="strong small">@{post.author.username}</div>
        {words && <div className="muted small share-preview-text">{words}</div>}
      </div>
    </div>
  );
}

const OUT = [
  { key: "whatsapp", label: "WhatsApp", url: (l, t) => `https://wa.me/?text=${encodeURIComponent(`${t} ${l}`.trim())}` },
  { key: "telegram", label: "Telegram", url: (l, t) => `https://t.me/share/url?url=${encodeURIComponent(l)}&text=${encodeURIComponent(t)}` },
  { key: "x", label: "X", url: (l, t) => `https://x.com/intent/post?url=${encodeURIComponent(l)}&text=${encodeURIComponent(t)}` },
  { key: "email", label: tr("Email"), url: (l, t) => `mailto:?subject=${encodeURIComponent(t || tr("A post on Human"))}&body=${encodeURIComponent(l)}` },
];

/**
 * The share sheet: send to people you chat with, or take the link elsewhere.
 * onQuote: when set, offers "Quote" (write your own post around this one).
 */
export default function ShareModal({ post, onClose, onShared, onQuote }) {
  const { user: me } = useAuth();
  const [picked, setPicked] = useState([]);
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  // Chats that already have the post, and its note, when a later one failed and Send is pressed again.
  const delivered = useRef(new Set());
  const noted = useRef(new Set());

  const link = `${location.origin}/p/${post.id}`;
  const blurb = (post.title || post.caption || "").split("\n")[0].slice(0, 100);

  const counted = async () => {
    const r = await api(`/posts/${post.id}/share`, { method: "POST", body: { method: "link" } }).catch(() => null);
    r && onShared?.(r.share_count);
  };
  const flash = (text) => {
    setMsg(text);
    setTimeout(() => setMsg((m) => (m === text ? "" : m)), 2500);
  };

  const copy = async () => {
    if (await copyText(link)) flash(tr("Link copied"));
    else setMsg(link);
    counted();
  };
  // The phone's own share sheet (Android's in the app, the browser's elsewhere).
  const native = async () => {
    if (await shareOut({ title: blurb || tr("A post on Human"), url: link })) counted();
  };
  const out = (o) => {
    window.open(o.url(link, blurb), "_blank", "noopener");
    counted();
  };

  const send = async () => {
    setBusy(true);
    try {
      // Sent from here and not by the server, so in an encrypted chat it can't tell which post it is.
      for (const x of picked) {
        const id = await chatOf(x);
        if (!delivered.current.has(id)) await sendMessage(me, id, { kind: "post", post_id: post.id });
        delivered.current.add(id);
        if (note.trim() && !noted.current.has(id)) await sendMessage(me, id, { kind: "text", body: note });
        noted.current.add(id);
      }
      await counted();
      setSent(true);
      setTimeout(onClose, 900);
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const canNative = isNative || (typeof navigator !== "undefined" && !!navigator.share);

  return (
    <Modal
      title={tr("Share")}
      onClose={onClose}
      footer={
        picked.length > 0 ? (
          <div className="stack">
            <input placeholder={tr("Add a message…")} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} autoFocus />
            <button className="btn primary share-send" disabled={busy || sent} onClick={send}>
              {sent ? <><Icon name="check" size={18} /> {tr("Sent")}</> : (picked.length > 1 ? tr("Send separately to {n}", { n: picked.length }) : tr("Send"))}
            </button>
            {msg && <p role="alert" className="error small">{msg}</p>}
          </div>
        ) : (
          <div className="stack">
            <div className="share-out" role="group" aria-label={tr("Share elsewhere")}>
              <button className="share-out-btn" onClick={copy}><span className="share-out-icon"><Icon name="clip" size={20} /></span>{tr("Copy link")}</button>
              {canNative && <button className="share-out-btn" onClick={native}><span className="share-out-icon"><Icon name="up" size={20} /></span>{tr("More apps")}</button>}
              {onQuote && <button className="share-out-btn" onClick={() => { onClose(); onQuote(); }}><span className="share-out-icon"><Icon name="quote" size={20} /></span>{tr("Quote")}</button>}
              {OUT.map((o) => (
                <button key={o.key} className="share-out-btn" onClick={() => out(o)}>
                  <span className={`share-out-icon brand-${o.key}`}>{o.key === "email" ? <Icon name="mail" size={20} /> : o.label[0]}</span>
                  {o.label}
                </button>
              ))}
            </div>
            {msg && <p className="muted small center">{msg}</p>}
          </div>
        )
      }
    >
      <Preview post={post} />
      <ChatPicker me={me} picked={picked} onPick={setPicked} />
    </Modal>
  );
}
