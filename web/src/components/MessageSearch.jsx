import { useState } from "react";
import { Link } from "react-router-dom";
import { timeAgo } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { snippet, useMessageSearch } from "../lib/messageSearch";
import { locale, tr, trn } from "../lib/tr";
import Avatar from "./Avatar";
import Icon from "./Icon";
import Modal from "./Modal";

const day = (iso) => new Date(iso).toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });

/**
 * Messages containing `q`, newest first, searched on this device.
 * In all chats, or only in `convId`. `render` and `titleOf` draw the chat a match is in.
 */
export default function MessageHits({ me, q, convId, convs, render, titleOf, onPick }) {
  const term = useDebounced(q.trim(), 200);
  const { hits, busy, done, reached, missing, error, more } = useMessageSearch(me, term, convId);
  const chats = new Map((convs || []).map((c) => [c.id, c]));
  const shown = hits.filter((h) => chats.has(h.conv)); // you may have left a chat since
  return (
    <div className="hits">
      {shown.map((h) => {
        const chat = chats.get(h.conv);
        return (
          <Link key={h.id} to={`/messages/${h.conv}?m=${h.id}`} className="hit plain" onClick={onPick}>
            {render ? render(chat, h) : <Avatar user={chat.members.find((m) => m.id === h.sender?.id) || h.sender || {}} size={36} />}
            <span className="grow hit-text">
              <span className="hit-top">
                <span className="strong ellipsis">{titleOf ? titleOf(chat) : h.sender?.id === me.id ? tr("You") : h.sender?.username || tr("Deleted account")}</span>
                <span className="conv-time">{timeAgo(h.at)}</span>
              </span>
              <span className="hit-body">
                {titleOf && (h.sender?.id === me.id ? `${tr("You")}: ` : chat.is_group && h.sender ? `${h.sender.username}: ` : "")}
                {snippet(h.text, term).map(([text, on], i) => (on ? <mark key={i}>{text}</mark> : text))}
              </span>
            </span>
          </Link>
        );
      })}
      <div className="hits-foot muted small" role="status">
        {busy ? (
          <><span className="spinner-dot" aria-hidden="true" /> {reached ? tr("Searching back to {reached}…", { reached: day(reached) }) : tr("Searching…")}</>
        ) : error ? (
          <>{error} <button type="button" className="linkish" onClick={more}>{tr("Try again")}</button></>
        ) : !done && reached ? (
          <>{tr("Searched back to {reached}.", { reached: day(reached) })} <button type="button" className="linkish" onClick={more}>{tr("Search further back")}</button></>
        ) : done && !shown.length ? (
          tr("No messages match “{term}”.", { term })
        ) : null}
        {!busy && missing > 0 && <span className="hits-missing">{trn(missing, "{n} message from before this browser had a key can't be searched.", "{n} messages from before this browser had a key can't be searched.")}</span>}
      </div>
    </div>
  );
}

/** Search within one chat, opened from its details. */
export function ChatSearch({ me, conv, title, onClose }) {
  const [q, setQ] = useState("");
  return (
    <Modal title={tr("Search {title}", { title })} onClose={onClose}>
      <div className="chat-search">
        <label className="conv-search">
          <Icon name="search" size={16} />
          <input type="search" autoFocus placeholder={tr("Search messages")} aria-label={tr("Search messages")} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {q.trim().length > 1 ? (
          <MessageHits me={me} q={q} convId={conv.id} convs={[conv]} onPick={onClose} />
        ) : (
          <p className="muted small center pad">{tr("Messages are searched on this device, so nobody else sees what you look for.")}</p>
        )}
      </div>
    </Modal>
  );
}
