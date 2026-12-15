import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { duration, timeAgo } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { live } from "../lib/live";
import Avatar from "../components/Avatar";
import Menu from "../components/Menu";
import Modal from "../components/Modal";
import { VoiceRecorder } from "../components/Pickers";
import { EmojiPanel, Lightbox, MediaPanel, VoicePlayer } from "../components/Chat";
import { barValue, checkFile, describe as describeUpload, kindOf, retryable, upload } from "../lib/upload";
import HumanBadge from "../components/HumanBadge";
import { Thumb } from "../components/PostMedia";
import { toast } from "../components/PostCard";
import ReportModal from "../components/ReportModal";
import Icon from "../components/Icon";
import RichText from "../components/RichText";
import { ask } from "../components/Dialogs";

const others = (c, me) => c.members.filter((m) => m.id !== me.id);
const chatTitle = (c, me) => c.title || others(c, me).map((m) => m.username).join(", ") || "Just you";

function preview(m, me) {
  if (!m) return "";
  if (m.deleted) return "Message unsent";
  const who = m.sender?.id === me.id ? "You: " : "";
  const text = { text: m.body, sticker: m.attachment_url ? "sent a sticker" : m.body, gif: "sent a GIF", image: "sent a photo", video: "sent a video", voice: "sent a voice message", post: "shared a post", system: m.body }[m.kind];
  return m.kind === "system" ? text : who + text;
}

/** Two overlapping faces for a group, one face for a person. */
export function ChatAvatar({ conv, me, size = 48 }) {
  if (!conv.is_group) return <Avatar user={others(conv, me)[0] || me} size={size} />;
  const faces = others(conv, me).slice(0, 2);
  if (faces.length < 2) return <Avatar user={{ display_name: conv.title || "Group" }} size={size} />;
  const s = Math.round(size * 0.72);
  return (
    <span className="group-avatar" style={{ width: size, height: size }}>
      <Avatar user={faces[1]} size={s} />
      <Avatar user={faces[0]} size={s} />
    </span>
  );
}

const FILTERS = [
  ["all", "All"],
  ["unread", "Unread"],
  ["groups", "Groups"],
];

function ConvRow({ c, me, on, typing, onPrefs }) {
  const unread = c.unread_count > 0;
  const other = !c.is_group && others(c, me)[0];
  return (
    <div className={`conv-row${on ? " on" : ""}${unread ? " unread" : ""}`}>
      <Link to={`/messages/${c.id}`} className="conv plain" aria-current={on ? "page" : undefined}>
        <ChatAvatar conv={c} me={me} />
        <div className="grow conv-text">
          <div className="conv-top">
            <span className="conv-name ellipsis">{chatTitle(c, me)}{other && <HumanBadge user={other} size={12} />}</span>
            {c.last_message && <span className="conv-time">{timeAgo(c.last_message.created_at)}</span>}
          </div>
          <div className="conv-bottom">
            {typing ? (
              <span className="conv-typing"><TypingDots /> {c.is_group ? `${typing} is typing` : "typing"}</span>
            ) : (
              <span className="conv-preview ellipsis">{preview(c.last_message, me) || "Say hello"}</span>
            )}
            <span className="conv-marks">
              {c.muted && <Icon name="bellOff" size={14} />}
              {c.pinned && <Icon name="pinFill" size={13} />}
              {unread && <span className={c.muted ? "unread-pill quiet" : "unread-pill"}>{c.unread_count > 9 ? "9+" : c.unread_count}</span>}
            </span>
          </div>
        </div>
      </Link>
      <div className="conv-menu">
        <Menu
          items={[
            { label: c.pinned ? "Unpin chat" : "Pin to top", onClick: () => onPrefs(c, { pinned: !c.pinned }) },
            { label: c.muted ? "Unmute" : "Mute", onClick: () => onPrefs(c, { muted: !c.muted }) },
          ]}
        />
      </div>
    </div>
  );
}

export function TypingDots() {
  return <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>;
}

export default function Messages() {
  const { id } = useParams();
  const { user: me } = useAuth();
  const navigate = useNavigate();
  const [convs, setConvs] = useState(null);
  const [newChat, setNewChat] = useState(false);
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [typingIn, setTypingIn] = useState({});

  const load = useCallback(() => api("/conversations").then(setConvs).catch(() => setConvs([])), []);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const timers = {};
    const off = live.on((ev) => {
      if (ev.type === "message" || ev.type === "read" || ev.type === "unsend") load();
      if (ev.type === "message") setTypingIn((t) => ({ ...t, [ev.conversation_id]: null }));
      if (ev.type === "typing" && ev.user_id !== me.id) {
        setTypingIn((t) => ({ ...t, [ev.conversation_id]: ev.username || "Someone" }));
        clearTimeout(timers[ev.conversation_id]);
        timers[ev.conversation_id] = setTimeout(() => setTypingIn((t) => ({ ...t, [ev.conversation_id]: null })), 4000);
      }
    });
    return () => {
      off();
      Object.values(timers).forEach(clearTimeout);
    };
  }, [load, me.id]);

  const setPrefs = async (c, body) => {
    try {
      const updated = await api(`/conversations/${c.id}/prefs`, { method: "PUT", body });
      setConvs((all) => all.map((x) => (x.id === c.id ? updated : x)));
      load();
      toast(body.pinned === true ? "Pinned to the top" : body.pinned === false ? "Unpinned" : body.muted ? "Muted. It won't count toward your badge" : "Unmuted");
    } catch (e) {
      toast(e.message);
    }
  };

  const current = convs?.find((c) => c.id === id);
  const needle = q.trim().toLowerCase().replace(/^@/, "");
  const shown = (convs || []).filter((c) => {
    if (filter === "unread" && !c.unread_count) return false;
    if (filter === "groups" && !c.is_group) return false;
    if (!needle) return true;
    return chatTitle(c, me).toLowerCase().includes(needle) || c.members.some((m) => (m.display_name || "").toLowerCase().includes(needle));
  });
  const unreadChats = (convs || []).filter((c) => c.unread_count > 0).length;
  const pinned = shown.filter((c) => c.pinned);
  const rest = shown.filter((c) => !c.pinned);
  const row = (c) => <ConvRow key={c.id} c={c} me={me} on={c.id === id} typing={typingIn[c.id]} onPrefs={setPrefs} />;

  return (
    <div className={id ? "messages has-thread" : "messages"}>
      <aside className="conv-list">
        <div className="conv-head">
          <div>
            <h1>Messages</h1>
            <div className="muted small">@{me.username}</div>
          </div>
          <span className="row gap-s">
            <button className="icon-btn" onClick={() => setNewChat("group")} aria-label="New group" title="New group"><Icon name="users" /></button>
            <button className="icon-btn ink" onClick={() => setNewChat("dm")} aria-label="New message" title="New message"><Icon name="compose" /></button>
          </span>
        </div>
        <div className="conv-tools">
          <label className="conv-search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="Search chats" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search chats" />
          </label>
          <div className="conv-filters" role="tablist">
            {FILTERS.map(([k, label]) => (
              <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "chip on" : "chip"} onClick={() => setFilter(k)}>
                {label}{k === "unread" && unreadChats > 0 && <span className="chip-count">{unreadChats}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="conv-scroll">
          {convs === null && Array.from({ length: 6 }, (_, i) => <div key={i} className="conv-skel"><span className="skeleton round" /><span className="grow"><span className="skeleton line" /><span className="skeleton line short" /></span></div>)}
          {convs?.length === 0 && (
            <div className="conv-empty">
              <p className="strong">No chats yet</p>
              <p className="muted small">Message someone you follow, or start a group.</p>
              <button className="btn primary small" onClick={() => setNewChat("dm")}>New message</button>
            </div>
          )}
          {convs?.length > 0 && shown.length === 0 && <p className="muted small pad center">{needle ? `No chats match “${q.trim()}”.` : filter === "unread" ? "You're all caught up." : "No group chats yet."}</p>}
          {pinned.length > 0 && <div className="conv-section"><Icon name="pin" size={12} /> Pinned</div>}
          {pinned.map(row)}
          {pinned.length > 0 && rest.length > 0 && <div className="conv-section">All chats</div>}
          {rest.map(row)}
        </div>
      </aside>
      <section className="thread">
        {id && current && <Thread key={id} conv={current} typingName={typingIn[id]} onChanged={load} onPrefs={setPrefs} onLeft={() => { load(); navigate("/messages"); }} />}
        {id && convs && !current && <div className="center muted pad">This chat doesn't exist or you left it.</div>}
        {!id && (
          <div className="thread-empty">
            <div className="empty-art" aria-hidden="true">
              <span className="b1">Hey! Are you around?</span>
              <span className="b2">Yes, just got back 👋</span>
            </div>
            <h3>Talk to real people</h3>
            <p className="muted">Every message here is from a person. Send photos, voice notes, GIFs and stickers to a friend or a group.</p>
            <div className="row gap center-row"><button className="btn primary" onClick={() => setNewChat("dm")}>Send message</button><button className="btn" onClick={() => setNewChat("group")}>New group</button></div>
          </div>
        )}
      </section>
      {newChat && <NewChat group={newChat === "group"} onClose={() => setNewChat(false)} onCreated={(c) => { setNewChat(false); load(); navigate(`/messages/${c.id}`); }} />}
    </div>
  );
}

function NewChat({ onClose, onCreated, group: startAsGroup = false }) {
  const { user: me } = useAuth();
  const [q, setQ] = useState("");
  const [results, setResults] = useState(null);
  const [suggested, setSuggested] = useState([]);
  const [picked, setPicked] = useState([]);
  const [title, setTitle] = useState("");
  const [group, setGroup] = useState(startAsGroup);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const term = useDebounced(q);
  useEffect(() => {
    api(`/users/${me.username}/following`).then((r) => setSuggested((r.items || r).slice(0, 30))).catch(() => {});
  }, [me.username]);
  useEffect(() => {
    if (!term.trim()) return setResults(null);
    api(`/search/users?q=${encodeURIComponent(term.replace(/^@/, ""))}`).then((r) => setResults(r.filter((u) => u.id !== me.id))).catch(() => setResults([]));
  }, [term, me.id]);
  const isPicked = (u) => picked.some((x) => x.id === u.id);
  const toggle = (u) => {
    if (!group) {
      setPicked([u]);
      return;
    }
    setPicked(isPicked(u) ? picked.filter((x) => x.id !== u.id) : [...picked, u]);
    setQ("");
  };
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      onCreated(await api("/conversations", { method: "POST", body: { usernames: picked.map((u) => u.username), title: group ? title.trim() : "" } }));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const list = results ?? suggested;
  const canStart = group ? picked.length >= 2 : picked.length === 1;
  return (
    <Modal
      title={group ? "New group" : "New message"}
      onClose={onClose}
      footer={
        <div className="stack">
          {group && (
            <input placeholder={picked.length >= 2 ? "Name the group (optional)" : "Pick at least 2 people"} value={title} maxLength={60} disabled={picked.length < 2} onChange={(e) => setTitle(e.target.value)} />
          )}
          <button className="btn primary" disabled={!canStart || busy} onClick={start}>
            {group ? `Create group${picked.length >= 2 ? ` with ${picked.length}` : ""}` : "Chat"}
          </button>
          {error && <p className="error small">{error}</p>}
        </div>
      }
    >
      <div className="newchat">
        <div className="seg full">
          <button type="button" className={!group ? "on" : ""} onClick={() => { setGroup(false); setPicked(picked.slice(0, 1)); }}><Icon name="messages" size={16} /> Message</button>
          <button type="button" className={group ? "on" : ""} onClick={() => setGroup(true)}><Icon name="users" size={16} /> Group</button>
        </div>
        <div className="to-field">
          <span className="muted">To:</span>
          {picked.map((u) => (
            <span key={u.id} className="to-chip">
              <Avatar user={u} size={20} /> {u.username}
              <button type="button" aria-label={`Remove ${u.username}`} onClick={() => setPicked(picked.filter((x) => x.id !== u.id))}><Icon name="close" size={12} /></button>
            </span>
          ))}
          <input autoFocus placeholder="Search name or @username" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="tiny muted section-label">{results ? `${results.length} ${results.length === 1 ? "person" : "people"}` : "People you follow"}</div>
        <div className="people-list">
          {list.map((u) => (
            <button type="button" key={u.id} className={isPicked(u) ? "person on" : "person"} onClick={() => toggle(u)}>
              <Avatar user={u} size={44} />
              <span className="grow">
                <span className="strong">{u.display_name || u.username}<HumanBadge user={u} size={13} /></span>
                <span className="muted small">@{u.username}{u.is_private ? " · private" : ""}</span>
              </span>
              <span className={group ? "pick-box" : "pick-dot"} aria-hidden="true">{isPicked(u) && <Icon name="check" size={14} stroke={3} />}</span>
            </button>
          ))}
          {results?.length === 0 && <p className="muted small pad">No one matches “{q}”.</p>}
          {!results && suggested.length === 0 && <p className="muted small pad">Search for anyone by name or username.</p>}
        </div>
      </div>
    </Modal>
  );
}

/** The story a message replies or reacts to, shown above the bubble. */
function StoryRef({ story, mine, reaction }) {
  const what = reaction ? "Reacted to" : "Replied to";
  const whose = mine ? `${story.author ? `@${story.author}'s` : "their"} story` : "your story";
  return (
    <div className={mine ? "story-ref mine" : "story-ref"}>
      <span className="tiny muted">{what} {whose}</span>
      {story.unavailable ? (
        <div className="story-ref-gone tiny muted">Story unavailable</div>
      ) : (
        <img src={story.thumb_url || story.url} alt="" className={story.expired ? "expired" : ""} loading="lazy" />
      )}
    </div>
  );
}

const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D|\p{Emoji_Modifier}|\p{Extended_Pictographic})*\s*){1,3}$/u;
const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/;

/** Message text with web links, #tags and @names made tappable. */
function MessageText({ text }) {
  return text.split(URL_RE).map((part, i) =>
    i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer nofollow" className="msg-link">{part.replace(/^https?:\/\//, "")}</a> : <RichText key={i} text={part} />
  );
}

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const GROUP_GAP = 5 * 60_000;

/** "Today 2:14 PM", "Yesterday 9:02 AM", "Mon 9:02 AM" or "Dec 3, 9:02 AM". */
function stamp(iso) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday ${time}`;
  if (today - d < 6 * 86_400_000) return `${d.toLocaleDateString([], { weekday: "long" })} ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" })}, ${time}`;
}

/** Where each message sits in a run of messages from the same person, and where time breaks go. */
function layout(items) {
  return items.map((m, i) => {
    const prev = items[i - 1];
    const next = items[i + 1];
    const joins = (a, b) => a && b && a.kind !== "system" && b.kind !== "system" && a.sender?.id === b.sender?.id && new Date(b.created_at) - new Date(a.created_at) < GROUP_GAP && sameDay(a.created_at, b.created_at);
    const breakBefore = !prev || !sameDay(prev.created_at, m.created_at) || new Date(m.created_at) - new Date(prev.created_at) > 60 * 60_000;
    const withPrev = !breakBefore && joins(prev, m);
    const nextBreak = next && (!sameDay(m.created_at, next.created_at) || new Date(next.created_at) - new Date(m.created_at) > 60 * 60_000);
    const withNext = !nextBreak && joins(m, next);
    const pos = withPrev && withNext ? "middle" : withPrev ? "last" : withNext ? "first" : "single";
    return { m, pos, breakBefore };
  });
}

const QUICK_REACTIONS = ["❤️", "😂", "😮", "😢", "😡", "👍", "🔥", "🙌"];

function describe(m) {
  if (m.deleted) return "Message unsent";
  if (m.kind === "text") return m.body;
  return { image: "Photo", video: "Video", gif: "GIF", voice: "Voice message", post: "Shared post", sticker: m.attachment_url ? "Sticker" : m.body }[m.kind] || "Message";
}

function ReplyQuote({ r, mine, meName }) {
  const who = r.sender === meName ? "yourself" : r.sender ? `@${r.sender}` : "a message";
  const jump = () => {
    const el = document.getElementById(`msg-${r.id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  };
  return (
    <button type="button" className={mine ? "reply-quote mine" : "reply-quote"} onClick={jump}>
      <span className="tiny muted"><Icon name="reply" size={12} /> {mine ? "You replied to" : "Replied to"} {who}</span>
      <span className="reply-quote-body">{r.deleted ? <i>Message unsent</i> : describe(r)}</span>
    </button>
  );
}

function Reactions({ list, meId, onToggle }) {
  if (!list?.length) return null;
  const groups = [];
  for (const r of list) {
    const g = groups.find((x) => x.emoji === r.emoji);
    if (g) g.people.push(r);
    else groups.push({ emoji: r.emoji, people: [r] });
  }
  return (
    <div className="reactions">
      {groups.map((g) => {
        const mineToo = g.people.some((p) => p.user_id === meId);
        return (
          <button
            key={g.emoji}
            type="button"
            className={mineToo ? "reaction-chip mine" : "reaction-chip"}
            title={g.people.map((p) => p.username).join(", ")}
            onClick={() => onToggle(g.emoji)}
          >
            {g.emoji}
            {g.people.length > 1 && <span>{g.people.length}</span>}
          </button>
        );
      })}
    </div>
  );
}

function Bubble({ m, mine, showName, pos = "single", footer, onUnsend, onReport, onReply, onReact, me }) {
  const [picking, setPicking] = useState(false);
  const [allEmoji, setAllEmoji] = useState(false);
  const [viewing, setViewing] = useState(null);
  const wrap = useRef(null);
  useEffect(() => {
    if (!picking) return;
    const close = (e) => !wrap.current?.contains(e.target) && !e.target.closest?.(".react-all") && setPicking(false);
    const esc = (e) => e.key === "Escape" && setPicking(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [picking]);
  if (m.kind === "system") return <div className="sys-msg muted tiny">{m.body}</div>;
  const body = m.deleted ? (
    <span className="muted"><i>Message unsent</i></span>
  ) : m.kind === "text" ? (
    <span className="pre"><MessageText text={m.body} /></span>
  ) : m.kind === "sticker" ? (
    m.attachment_url ? <img src={m.attachment_url} alt="Sticker" className="sticker-img" loading="lazy" /> : <span className="sticker-big">{m.body}</span>
  ) : m.kind === "gif" || m.kind === "image" ? (
    <button type="button" className="media-open" onClick={() => setViewing("image")} aria-label="Open photo">
      <img src={m.attachment_url} alt="" className="msg-img" loading="lazy" />
    </button>
  ) : m.kind === "video" ? (
    <button type="button" className="media-open" onClick={() => setViewing("video")} aria-label="Play video">
      <video src={m.attachment_url} className="msg-img" preload="metadata" muted playsInline />
      <span className="media-play"><Icon name="play" size={22} /></span>
      {m.duration_ms ? <span className="media-len">{duration(m.duration_ms)}</span> : null}
    </button>
  ) : m.kind === "voice" ? (
    <VoicePlayer src={m.attachment_url} durationMs={m.duration_ms} />
  ) : m.kind === "post" ? (
    m.post ? (
      <Link to={`/p/${m.post.id}`} className="shared-post plain">
        <div className="row gap small"><Avatar user={m.post.author} size={22} /><b>{m.post.author.username}</b></div>
        <Thumb post={m.post} />
        {m.post.caption && <div className="small ellipsis2">{m.post.caption}</div>}
      </Link>
    ) : (
      <span className="muted small">This post is unavailable</span>
    )
  ) : null;
  const caption = !m.deleted && ["image", "video"].includes(m.kind) && m.body;
  const jumbo = !m.deleted && m.kind === "text" && EMOJI_ONLY.test(m.body.trim());
  const plain = (!m.deleted && ["sticker", "gif", "image", "video", "post"].includes(m.kind) && !caption) || jumbo;
  const showAvatar = !mine && (pos === "last" || pos === "single");
  const myReaction = m.reactions?.find((r) => r.user_id === me.id)?.emoji;
  const toggle = (emoji) => {
    setPicking(false);
    onReact(m, myReaction === emoji ? null : emoji);
  };
  return (
    <div id={`msg-${m.id}`} ref={wrap} className={`msg pos-${pos}${mine ? " mine" : ""}${m.reactions?.length ? " has-reactions" : ""}`}>
      {!mine && (showAvatar ? <Link to={`/${m.sender?.username}`} className="plain msg-avatar" tabIndex={-1}><Avatar user={m.sender} size={28} /></Link> : <span className="msg-avatar-gap" />)}
      <div className="msg-col">
        {showName && !mine && <div className="tiny muted">{m.sender?.username}</div>}
        {m.reply_to && <ReplyQuote r={m.reply_to} mine={mine} meName={me.username} />}
        {m.story && !m.deleted && <StoryRef story={m.story} mine={mine} reaction={m.kind === "sticker"} />}
        <div className="bubble-wrap">
          {picking && (
            <div className="react-bar" role="menu" aria-label="React">
              {QUICK_REACTIONS.map((e, i) => (
                <button key={e} type="button" style={{ animationDelay: `${i * 22}ms` }} className={myReaction === e ? "on" : ""} aria-label={`React ${e}`} onClick={() => toggle(e)}>{e}</button>
              ))}
              <button type="button" className="react-more" aria-label="More emoji" onClick={() => setAllEmoji(true)}><Icon name="plus" size={16} /></button>
            </div>
          )}
          <div
            className={`bubble${plain ? " plain-bubble" : ""}${jumbo ? " jumbo" : ""}`}
            title={new Date(m.created_at).toLocaleString()}
            onDoubleClick={() => !m.deleted && toggle("❤️")}
          >
            {body}
            {caption && <div className="msg-caption pre">{caption}</div>}
          </div>
          {allEmoji && (
            <div className="react-all">
              <EmojiPanel onPick={(e) => { setAllEmoji(false); toggle(e); }} onClose={() => setAllEmoji(false)} />
            </div>
          )}
        </div>
        {viewing && <Lightbox src={m.attachment_url} kind={viewing} caption={caption} onClose={() => setViewing(null)} />}
        <Reactions list={m.reactions} meId={me.id} onToggle={toggle} />
        {footer}
      </div>
      {!m.deleted && (
        <div className="msg-actions">
          <button type="button" className="icon-btn" aria-label="React" onClick={() => setPicking(!picking)}><Icon name="smile" size={18} /></button>
          <button type="button" className="icon-btn" aria-label="Reply" onClick={() => onReply(m)}><Icon name="reply" size={18} /></button>
          <Menu items={[{ label: "Reply", onClick: () => onReply(m) }, mine && { label: "Unsend", danger: true, onClick: () => onUnsend(m) }, !mine && { label: "Report", danger: true, onClick: () => onReport(m) }]} />
        </div>
      )}
    </div>
  );
}

/** The top of a chat: who you're talking to, before the first message. */
function ChatIntro({ conv, me }) {
  const other = !conv.is_group && others(conv, me)[0];
  return (
    <div className="chat-intro">
      <ChatAvatar conv={conv} me={me} size={88} />
      <h2>{other ? other.display_name || other.username : chatTitle(conv, me)}{other && <HumanBadge user={other} size={16} />}</h2>
      {other ? (
        <>
          <div className="muted small">@{other.username}</div>
          <Link to={`/${other.username}`} className="btn small">View profile</Link>
        </>
      ) : (
        <div className="muted small">{conv.members.length} people · {others(conv, me).map((m) => m.username).slice(0, 4).join(", ")}{conv.members.length > 5 ? "…" : ""}</div>
      )}
    </div>
  );
}

function Thread({ conv, onChanged, onPrefs, onLeft }) {
  const { user: me } = useAuth();
  const [items, setItems] = useState([]); // oldest first
  const [next, setNext] = useState(undefined);
  const [text, setText] = useState("");
  const [picker, setPicker] = useState(null);
  const [typing, setTyping] = useState(null);
  const [info, setInfo] = useState(false);
  const [reporting, setReporting] = useState(null);
  const [error, setError] = useState("");
  const [replyTo, setReplyTo] = useState(null);
  const [pending, setPending] = useState([]); // photos and videos waiting to be sent
  const [recording, setRecording] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef(null);
  const input = useRef(null);
  const scroller = useRef(null);
  const stick = useRef(true);
  const lastTyping = useRef(0);
  const [fresh, setFresh] = useState(0); // messages that arrived while you were scrolled up
  const [away, setAway] = useState(false);
  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setFresh(0);
  };

  const loadOlder = useCallback(
    async (cursor) => {
      const r = await api(`/conversations/${conv.id}/messages${cursor ? `?before=${encodeURIComponent(cursor)}` : ""}`);
      setItems((old) => [...r.items.slice().reverse(), ...(cursor ? old : [])]);
      setNext(r.next_cursor);
    },
    [conv.id]
  );

  useEffect(() => {
    stick.current = true;
    loadOlder();
    api(`/conversations/${conv.id}/read`, { method: "POST" }).then(onChanged).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.id]);

  useEffect(
    () =>
      live.on((ev) => {
        if (ev.conversation_id !== conv.id) return;
        if (ev.type === "message") {
          setItems((old) => (old.some((m) => m.id === ev.message.id) ? old : [...old, ev.message]));
          setTyping(null);
          if (!stick.current && ev.message.sender?.id !== me.id) setFresh((n) => n + 1);
          if (ev.message.sender?.id !== me.id) api(`/conversations/${conv.id}/read`, { method: "POST" }).catch(() => {});
        }
        if (ev.type === "reaction") setItems((old) => old.map((m) => (m.id === ev.message_id ? { ...m, reactions: ev.reactions } : m)));
        if (ev.type === "unsend") setItems((old) => old.map((m) => (m.id === ev.message_id ? { ...m, deleted: true, body: "", attachment_url: null } : m)));
        if (ev.type === "typing" && ev.user_id !== me.id) {
          setTyping(conv.members.find((m) => m.id === ev.user_id) || { username: ev.username || "Someone" });
          clearTimeout(setTyping.t);
          setTyping.t = setTimeout(() => setTyping(null), 4000);
        }
      }),
    [conv.id, conv.members, me.id]
  );

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, typing]);

  const onScroll = (e) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stick.current && fresh) setFresh(0);
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 400);
    if (el.scrollTop < 60 && next) {
      const before = el.scrollHeight;
      const cursor = next;
      setNext(null);
      loadOlder(cursor).then(() => requestAnimationFrame(() => (el.scrollTop = el.scrollHeight - before)));
    }
  };

  const send = async (body) => {
    setError("");
    stick.current = true;
    const reply = replyTo;
    setReplyTo(null);
    try {
      const m = await api(`/conversations/${conv.id}/messages`, { method: "POST", body: reply ? { ...body, reply_to: reply.id } : body });
      setItems((old) => (old.some((x) => x.id === m.id) ? old : [...old, m]));
      onChanged();
    } catch (e) {
      setError(e.message);
    }
  };

  const sending = useRef(new Map()); // uploads in flight, so removing one cancels it
  const startPending = (item) => {
    const patch = (p) => setPending((all) => all.map((x) => (x.key === item.key ? { ...x, ...p } : x)));
    const ctrl = new AbortController();
    sending.current.set(item.key, ctrl);
    patch({ error: "", u: { phase: "preparing", progress: 0 } });
    upload(item.file, { signal: ctrl.signal, onUpdate: (u) => patch({ u }) })
      .then((media) => patch({ media, u: null }))
      .catch((e) => e.name !== "AbortError" && patch({ error: e.message, canRetry: retryable(e), u: null }))
      .finally(() => sending.current.delete(item.key));
  };
  const addFiles = async (list) => {
    const files = [...list].filter((f) => ["image", "video"].includes(kindOf(f))).slice(0, 10 - pending.length);
    setPicker(null);
    input.current?.focus();
    const checks = await Promise.all(files.map((f) => checkFile(f)));
    setError(checks.find(Boolean) || "");
    files.forEach((file, i) => {
      if (checks[i]) return;
      const item = { key: `${file.name}-${file.size}-${Math.random()}`, file, kind: kindOf(file), preview: URL.createObjectURL(file), u: null, media: null, error: "" };
      setPending((p) => [...p, item]);
      startPending(item);
    });
  };
  const dropPending = (key) => {
    sending.current.get(key)?.abort();
    setPending((p) => {
      const gone = p.find((x) => x.key === key);
      if (gone) URL.revokeObjectURL(gone.preview);
      return p.filter((x) => x.key !== key);
    });
  };
  const ready = pending.length ? pending.every((p) => p.media || p.error) && pending.some((p) => p.media) : !!text.trim();
  const submit = async () => {
    if (!ready) return;
    if (pending.length) {
      const items = pending.filter((p) => p.media);
      const caption = text.trim();
      setPending([]);
      setText("");
      for (let i = 0; i < items.length; i++) {
        const p = items[i];
        await send({ kind: p.media.media_type === "video" ? "video" : "image", media_id: p.media.id, body: i === items.length - 1 ? caption : "" });
        URL.revokeObjectURL(p.preview);
      }
      return;
    }
    send({ kind: "text", body: text });
    setText("");
  };

  const onType = (v) => {
    setText(v);
    if (Date.now() - lastTyping.current > 3000) {
      lastTyping.current = Date.now();
      api(`/conversations/${conv.id}/typing`, { method: "POST" }).catch(() => {});
    }
  };

  const react = async (m, emoji) => {
    try {
      const r = await api(`/messages/${m.id}/reaction`, emoji ? { method: "PUT", body: { emoji } } : { method: "DELETE" });
      setItems((old) => old.map((x) => (x.id === m.id ? { ...x, reactions: r.reactions } : x)));
    } catch (e) {
      toast(e.message);
    }
  };
  const startReply = (m) => {
    setReplyTo(m);
    input.current?.focus();
  };

  const unsend = async (m) => {
    await api(`/messages/${m.id}`, { method: "DELETE" }).catch((e) => toast(e.message));
    setItems((old) => old.map((x) => (x.id === m.id ? { ...x, deleted: true } : x)));
  };

  const other = others(conv, me)[0];
  const rows = layout(items);
  // "Seen" goes under your latest message, once the others have opened the chat since.
  const lastMine = [...items].reverse().find((m) => m.sender?.id === me.id && !m.deleted);
  const lastMineIsLatest = lastMine && items.slice(items.indexOf(lastMine) + 1).every((m) => m.kind === "system");
  let receipt = null;
  if (lastMine && lastMineIsLatest) {
    const seers = others(conv, me).filter((m) => m.last_read_at && new Date(m.last_read_at) >= new Date(lastMine.created_at));
    receipt = !seers.length ? "Sent" : conv.is_group ? (seers.length === others(conv, me).length ? "Seen by everyone" : `Seen by ${seers.map((m) => m.username).slice(0, 3).join(", ")}${seers.length > 3 ? ` +${seers.length - 3}` : ""}`) : `Seen ${timeAgo(seers[0].last_read_at)} ago`;
  }

  return (
    <>
      <div className="thread-head">
        <Link to="/messages" className="icon-btn back plain" aria-label="Back"><Icon name="back" /></Link>
        <button type="button" className="thread-who plain" onClick={() => setInfo(true)} aria-label="Chat details">
          <ChatAvatar conv={conv} me={me} size={40} />
          <span className="grow ellipsis">
            <span className="strong row-inline">{chatTitle(conv, me)}{!conv.is_group && other && <HumanBadge user={other} size={13} />}{conv.muted && <Icon name="bellOff" size={13} />}</span>
            <span className={typing ? "tiny thread-sub typing-now" : "muted tiny thread-sub"}>
              {typing ? <>{conv.is_group ? `${typing.username} is typing` : "typing"} <TypingDots /></> : conv.is_group ? `${conv.members.length} people` : other ? `@${other.username}${other.display_name ? ` · ${other.display_name}` : ""}` : ""}
            </span>
          </span>
        </button>
        {!conv.is_group && other && <Link to={`/${other.username}`} className="icon-btn plain" aria-label="View profile" title="View profile"><Icon name="tag" /></Link>}
        <button className="icon-btn" onClick={() => setInfo(true)} aria-label="Chat details" title="Details"><Icon name="info" /></button>
      </div>
      <div
        className={dragging ? "thread-body dragging" : "thread-body"}
        ref={scroller}
        onScroll={onScroll}
        onLoadCapture={() => { const el = scroller.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }}
        onDragOver={(e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
      >
        {(next === null || (next === undefined && items.length === 0)) && <ChatIntro conv={conv} me={me} />}
        {next === null && items.length === 0 && (
          <div className="say-hi">
            <p className="muted small">No messages yet. Say hello.</p>
            <button type="button" className="wave-btn" onClick={() => send({ kind: "sticker", body: "👋" })}><span>👋</span> Wave</button>
          </div>
        )}
        {rows.map(({ m, pos, breakBefore }) => (
          <Fragment key={m.id}>
            {breakBefore && <div className="time-break"><span>{stamp(m.created_at)}</span></div>}
            <Bubble
              m={m}
              pos={pos}
              mine={m.sender?.id === me.id}
              showName={conv.is_group && (pos === "first" || pos === "single")}
              footer={m === lastMine && receipt ? <div className="receipt tiny muted">{receipt}</div> : null}
              onUnsend={unsend}
              onReport={setReporting}
              onReply={startReply}
              onReact={react}
              me={me}
            />
          </Fragment>
        ))}
        {typing && (
          <div className="msg pos-single typing-row" aria-live="polite">
            <Avatar user={typing} size={28} />
            <div className="bubble typing-bubble" aria-label={`${typing.username} is typing`}><TypingDots /></div>
          </div>
        )}
      </div>
      {(away || fresh > 0) && (
        <button type="button" className={fresh ? "jump-latest has-new" : "jump-latest"} onClick={toBottom} aria-label="Jump to latest">
          <Icon name="down" size={16} />{fresh > 0 && <span>{fresh} new</span>}
        </button>
      )}
      {picker === "emoji" && <EmojiPanel onPick={(e) => { setText((t) => t + e); input.current?.focus(); }} onClose={() => setPicker(null)} />}
      {picker === "media" && (
        <MediaPanel
          onGif={(u) => { setPicker(null); send({ kind: "gif", gif_url: u }); }}
          onSticker={(st) => { setPicker(null); send({ kind: "sticker", sticker_id: st.id }); }}
          onClose={() => setPicker(null)}
        />
      )}
      {error && <p className="error small pad">{error}</p>}
      {replyTo && (
        <div className="reply-banner">
          <Icon name="reply" size={16} />
          <div className="grow ellipsis">
            <div className="tiny strong">Replying to {replyTo.sender?.id === me.id ? "yourself" : replyTo.sender?.username}</div>
            <div className="tiny muted ellipsis">{describe(replyTo)}</div>
          </div>
          <button type="button" className="icon-btn" aria-label="Cancel reply" onClick={() => setReplyTo(null)}><Icon name="close" size={16} /></button>
        </div>
      )}
      {pending.length > 0 && (
        <div className="pending-tray" aria-label="Ready to send">
          {pending.map((p) => (
            <div key={p.key} className={p.error ? "pending-item failed" : "pending-item"}>
              {p.kind === "video" ? <video src={p.preview} muted playsInline /> : <img src={p.preview} alt="" />}
              {p.media == null && !p.error && (
                <div className="pending-progress" title={describeUpload(p.u)}><span style={{ width: `${Math.round(barValue(p.u) * 100)}%` }} /></div>
              )}
              {p.error && (p.canRetry
                ? <button type="button" className="pending-error" title={`${p.error}. Tap to try again`} aria-label={`${p.error}. Try again`} onClick={() => startPending(p)}>↻</button>
                : <div className="pending-error" title={p.error}>!</div>)}
              {p.kind === "video" && <span className="pending-kind"><Icon name="play" size={12} /></span>}
              <button type="button" className="pending-x" aria-label="Remove" onClick={() => dropPending(p.key)}><Icon name="close" size={12} /></button>
            </div>
          ))}
          <button type="button" className="pending-add" onClick={() => fileRef.current.click()} aria-label="Add more"><Icon name="plus" size={20} /></button>
        </div>
      )}
      <form className={recording ? "thread-composer recording" : "thread-composer"} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {!recording && (
          <>
            <button type="button" className={picker === "emoji" ? "icon-btn on" : "icon-btn"} onClick={() => setPicker(picker === "emoji" ? null : "emoji")} aria-label="Emoji" title="Emoji"><Icon name="smile" /></button>
            <button type="button" className={picker === "media" ? "icon-btn on" : "icon-btn"} onClick={() => setPicker(picker === "media" ? null : "media")} aria-label="Stickers and GIFs" title="Stickers and GIFs"><Icon name="sticker" /></button>
            <button type="button" className="icon-btn" onClick={() => fileRef.current.click()} aria-label="Photos and videos" title="Photos and videos"><Icon name="image" /></button>
            <input ref={fileRef} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
            <textarea
              ref={input}
              rows={1}
              className="composer-input"
              placeholder={pending.length ? "Add a caption…" : replyTo ? "Reply…" : "Message…"}
              value={text}
              onChange={(e) => onType(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setReplyTo(null);
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
              }}
              onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); addFiles(files); } }}
              maxLength={4000}
            />
          </>
        )}
        {text.trim() || pending.length ? (
          <button className="send-round" disabled={!ready} aria-label="Send"><Icon name="send" size={18} /></button>
        ) : (
          <VoiceRecorder onActive={setRecording} onDone={(m) => send({ kind: "voice", media_id: m.id })} />
        )}
      </form>
      {info && <ChatInfo conv={conv} onClose={() => setInfo(false)} onChanged={onChanged} onPrefs={onPrefs} onLeft={onLeft} />}
      {reporting && <ReportModal targetType="message" targetId={reporting.id} onClose={() => setReporting(null)} />}
    </>
  );
}

function ChatInfo({ conv, onClose, onChanged, onPrefs, onLeft }) {
  const { user: me } = useAuth();
  const [title, setTitle] = useState(conv.title);
  const [add, setAdd] = useState("");
  const [error, setError] = useState("");
  const [media, setMedia] = useState(null);
  const [viewing, setViewing] = useState(null);
  const amAdmin = conv.members.find((m) => m.id === me.id)?.role === "admin";
  const other = !conv.is_group && others(conv, me)[0];
  useEffect(() => {
    api(`/conversations/${conv.id}/media`).then((r) => setMedia(r.items)).catch(() => setMedia([]));
  }, [conv.id]);
  const run = async (fn) => {
    setError("");
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <Modal title="Details" onClose={onClose}>
      <div className="chat-info">
        <div className="chat-info-head">
          <ChatAvatar conv={conv} me={me} size={72} />
          <div className="strong big">{other ? other.display_name || other.username : chatTitle(conv, me)}{other && <HumanBadge user={other} size={14} />}</div>
          <div className="muted small">{other ? `@${other.username}` : `${conv.members.length} people`}</div>
        </div>
        <div className="chat-info-actions">
          {other && <Link to={`/${other.username}`} className="info-action plain" onClick={onClose}><Icon name="tag" /><span>Profile</span></Link>}
          <button type="button" className={conv.pinned ? "info-action on" : "info-action"} onClick={() => onPrefs(conv, { pinned: !conv.pinned })}><Icon name={conv.pinned ? "pinOff" : "pin"} /><span>{conv.pinned ? "Unpin" : "Pin"}</span></button>
          <button type="button" className={conv.muted ? "info-action on" : "info-action"} onClick={() => onPrefs(conv, { muted: !conv.muted })}><Icon name={conv.muted ? "bell" : "bellOff"} /><span>{conv.muted ? "Unmute" : "Mute"}</span></button>
        </div>
        {conv.is_group && (
          <div className="row gap">
            <input value={title} maxLength={60} placeholder="Group name" onChange={(e) => setTitle(e.target.value)} />
            <button className="btn" disabled={title === conv.title} onClick={() => run(() => api(`/conversations/${conv.id}`, { method: "PATCH", body: { title } }))}>Rename</button>
          </div>
        )}
        <section>
          <div className="info-label">Shared photos and videos{media?.length ? ` · ${media.length}` : ""}</div>
          {media === null ? (
            <div className="shared-grid">{Array.from({ length: 3 }, (_, i) => <span key={i} className="skeleton" />)}</div>
          ) : media.length === 0 ? (
            <p className="muted small">Photos and videos you send each other will collect here.</p>
          ) : (
            <div className="shared-grid">
              {media.map((x) => (
                <button key={x.id} type="button" className="shared-cell" onClick={() => setViewing(x)} aria-label={x.kind === "video" ? "Play video" : "Open photo"}>
                  {x.kind === "video" ? <video src={x.url} muted playsInline preload="metadata" /> : <img src={x.url} alt="" loading="lazy" />}
                  {x.kind === "video" && <span className="pending-kind"><Icon name="play" size={12} /></span>}
                </button>
              ))}
            </div>
          )}
        </section>
        {viewing && <Lightbox src={viewing.url} kind={viewing.kind === "video" ? "video" : "image"} onClose={() => setViewing(null)} />}
        <section>
          <div className="info-label">{conv.is_group ? `Members · ${conv.members.length}` : "In this chat"}</div>
          {conv.members.map((m) => (
            <div key={m.id} className="user-row">
              <Link to={`/${m.username}`} className="user-row-link" onClick={onClose}>
                <Avatar user={m} size={36} />
                <div><div className="strong">{m.username}{m.id === me.id && <span className="muted"> (you)</span>}<HumanBadge user={m} size={12} /></div><div className="muted tiny">{m.role === "admin" && conv.is_group ? "Admin" : m.display_name}</div></div>
              </Link>
              {conv.is_group && amAdmin && m.id !== me.id && (
                <button className="btn small" onClick={() => run(() => api(`/conversations/${conv.id}/members/${m.username}`, { method: "DELETE" }))}>Remove</button>
              )}
            </div>
          ))}
        </section>
        {conv.is_group && amAdmin && (
          <div className="row gap">
            <input placeholder="Add by username" value={add} onChange={(e) => setAdd(e.target.value)} />
            <button className="btn" disabled={!add.trim()} onClick={() => run(async () => { await api(`/conversations/${conv.id}/members`, { method: "POST", body: { usernames: [add] } }); setAdd(""); })}>Add</button>
          </div>
        )}
        {conv.is_group && (
          <button className="btn danger" onClick={async () => (await ask("Leave this group?", { confirm: "Leave", danger: true })) && api(`/conversations/${conv.id}/members/${me.username}`, { method: "DELETE" }).then(() => { onClose(); onLeft(); })}>
            Leave group
          </button>
        )}
        {error && <p className="error small">{error}</p>}
      </div>
    </Modal>
  );
}
