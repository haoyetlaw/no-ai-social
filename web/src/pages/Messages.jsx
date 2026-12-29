import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, conversations, newKey } from "../lib/api";
import { useAuth } from "../lib/auth";
import { copyText } from "../lib/clipboard";
import { duration, timeAgo } from "../lib/format";
import { nextSound, useDebounced, useWhen } from "../lib/hooks";
import { useLongPress } from "../lib/useLongPress";
import { useSwipe } from "../lib/useSwipe";
import { firstFrame, touchOnly } from "../lib/device";
import { announce, byKeyboard, glide } from "../lib/a11y";
import { live } from "../lib/live";
import Avatar from "../components/Avatar";
import Menu from "../components/Menu";
import MentionBox from "../components/MentionBox";
import MessageSheet from "../components/MessageSheet";
import MuteModal from "../components/MuteModal";
import ForwardModal from "../components/ForwardModal";
import Modal from "../components/Modal";
import { VoiceRecorder } from "../components/Pickers";
import { EmojiPanel, Lightbox, MediaPanel, VoicePlayer } from "../components/Chat";
import { barValue, checkFile, describe as describeUpload, kindOf, retryable, upload } from "../lib/upload";
import HumanBadge from "../components/HumanBadge";
import { Thumb } from "../components/PostMedia";
import { toast } from "../components/PostCard";
import ReportModal from "../components/ReportModal";
import { BlockModal } from "../components/Safety";
import Icon from "../components/Icon";
import RichText from "../components/RichText";
import { composing, isEnter } from "../lib/keys";
import { ask } from "../components/Dialogs";
import { changedKeys, chatKeys, forgetAllKeys, forgetChatKeys, myDevice, openMessages, openReactions, safetyNumber, setVerified, verifiedNumber, withoutKeys } from "../lib/e2ee";
import { canEdit, editMessage, openInFull, reactTo, sendMessage, shouldEncrypt } from "../lib/chat";
import { canForward } from "../lib/forward";
import { onForget } from "../lib/cache";
import { draftOf, keepDraft, useDraft } from "../lib/drafts";
import { findUnsent, onSent, post, settled, throwAway, tryAgain, useOutbox } from "../lib/outbox";
import LoadError from "../components/LoadError";
import { ChatSkeleton } from "../components/Skeleton";
import { onRestored } from "../lib/keyBackup";
import { BackupNudge } from "../components/KeyBackup";
import MessageHits, { ChatSearch } from "../components/MessageSearch";
import { openFile, uploadSealed } from "../lib/sealedFiles";
import { SealedCell, SealedPhoto, SealedVideo, SealedVoice } from "../components/SealedMedia";
import { startCall, useCall } from "../lib/calls";
import { checkChat, joinGroupCall, useGroupCall } from "../lib/groupCalls";
import { locale, tr, trn } from "../lib/tr";
import { GroupCallBanner } from "../components/GroupCallScreen";

const others = (c, me) => c.members.filter((m) => m.id !== me.id);
const chatTitle = (c, me) => c.title || others(c, me).map((m) => m.username).join(", ") || tr("Just you");

const two = (n) => String(n).padStart(2, "0");
const callLength = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`);

/** "Missed video call", "Voice call · 3:12" from a call log message. */
export function callText(m, me) {
  let c = {};
  try {
    c = JSON.parse(m.body);
  } catch {
    /* old or odd entry */
  }
  const video = c.kind === "video";
  const mine = m.sender?.id === me.id;
  if (c.group) {
    if (c.status === "missed") return `${tr("Nobody joined")} · ${video ? tr("group video call") : tr("group voice call")}`;
    return [video ? tr("Group video call") : tr("Group voice call"), tr("{n} people", { n: c.people }), callLength(c.seconds || 0)].join(" · ");
  }
  if (c.status === "missed") return mine ? `${tr("No answer")} · ${video ? tr("video call") : tr("voice call")}` : video ? tr("Missed video call") : tr("Missed voice call");
  if (c.status === "declined") return mine ? (video ? tr("Declined video call") : tr("Declined voice call")) : video ? tr("You declined a video call") : tr("You declined a voice call");
  return `${video ? tr("Video call") : tr("Voice call")} · ${callLength(c.seconds || 0)}`;
}

function preview(m, me) {
  if (!m) return "";
  if (m.deleted) return tr("Message unsent");
  if (m.kind === "call") return callText(m, me);
  const who = m.sender?.id === me.id ? `${tr("You")}: ` : "";
  if (m.encrypted && m.kind === "text" && m.e2ee !== "ok") return who + tr("Encrypted message");
  const text = { text: m.body, sticker: m.attachment_url || !m.body ? tr("sent a sticker") : m.body, gif: tr("sent a GIF"), image: tr("sent a photo"), video: tr("sent a video"), voice: tr("sent a voice message"), post: tr("shared a post"), system: m.body }[m.kind];
  return m.kind === "system" ? text : who + text;
}

/** Two overlapping faces for a group, one face for a person. */
export function ChatAvatar({ conv, me, size = 48 }) {
  if (!conv.is_group) return <Avatar user={others(conv, me)[0] || me} size={size} />;
  const faces = others(conv, me).slice(0, 2);
  if (faces.length < 2) return <Avatar user={{ display_name: conv.title || tr("Group") }} size={size} />;
  const s = Math.round(size * 0.72);
  return (
    <span className="group-avatar" style={{ width: size, height: size }}>
      <Avatar user={faces[1]} size={s} />
      <Avatar user={faces[0]} size={s} />
    </span>
  );
}

const FILTERS = [
  ["all", tr("All")],
  ["unread", tr("Unread")],
  ["groups", tr("Groups")],
];

const isUnread = (c) => c.unread_count > 0 || c.marked_unread;

/** Asks, and then deletes a chat for this person only. Resolves to whether it did. */
async function deleteChat(c, me) {
  const ok = await ask(tr("Delete this chat?"), {
    body: c.is_group
      ? tr("Its messages disappear for you, on all your devices. Everyone else keeps them. You stay in the group, and the chat comes back when someone writes.")
      : tr("Its messages disappear for you, on all your devices. {name} keeps them. The chat comes back when one of you writes.", { name: chatTitle(c, me) }),
    confirm: tr("Delete"),
    danger: true,
  });
  if (!ok) return false;
  try {
    await api(`/conversations/${c.id}`, { method: "DELETE" });
  } catch (e) {
    toast(e.message);
    return false;
  }
  keepDraft(`chat:${c.id}`, me.id, null);
  toast(tr("Chat deleted"));
  return true;
}

function ConvRow({ c, me, on, typing, onPrefs, onMute, onRead, onDelete }) {
  const unread = isUnread(c);
  const draft = useDraft(`chat:${c.id}`, me.id);
  const onCall = useGroupCall((s) => !!s.chats[c.id] && !s.chats[c.id].ended_at);
  const other = !c.is_group && others(c, me)[0];
  const unsent = useOutbox(c.id).some((x) => x.state === "failed");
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
              <span className="conv-typing"><TypingDots /> {c.is_group ? tr("{typing} is typing", { typing }) : tr("typing")}</span>
            ) : unsent ? (
              <span className="conv-preview ellipsis error">{tr("Message not sent")}</span>
            ) : draft && !on && !unread ? (
              <span className="conv-preview ellipsis"><b>{tr("Draft:")}</b> {draft}</span>
            ) : (
              <span className="conv-preview ellipsis">{preview(c.last_message, me) || tr("Say hello")}</span>
            )}
            <span className="conv-marks">
              {onCall && <Icon name="phone" size={14} filled label={tr("Call going on")} />}
              {c.muted && <Icon name="bellOff" size={14} label={tr("Muted")} />}
              {c.pinned && <Icon name="pinFill" size={13} label={tr("Pinned")} />}
              {unread && <span className={c.muted ? "unread-pill quiet" : "unread-pill"}>{c.unread_count > 9 ? "9+" : c.unread_count || ""}<span className="sr-only"> {tr("unread")}</span></span>}
            </span>
          </div>
        </div>
      </Link>
      <div className="conv-menu">
        <Menu
          label={tr("Options for {name}", { name: chatTitle(c, me) })}
          items={[
            { label: c.pinned ? tr("Unpin chat") : tr("Pin to top"), onClick: () => onPrefs(c, { pinned: !c.pinned }) },
            { label: c.muted ? tr("Unmute") : tr("Mute"), onClick: () => (c.muted ? onPrefs(c, { muted: false }) : onMute(c)) },
            { label: unread ? tr("Mark as read") : tr("Mark as unread"), onClick: () => onRead(c, unread) },
            { label: tr("Delete chat"), danger: true, onClick: () => onDelete(c) },
          ]}
        />
      </div>
    </div>
  );
}

export function TypingDots() {
  return <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>;
}

/** How many chats the server gives at once. */
const PAGE_OF_CHATS = 100;

/** "3:40 PM", or with the day when it isn't today. */
const until = (iso) => new Date(iso).toLocaleString(locale, sameDay(iso, Date.now()) ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** The chats as they were a moment ago, to show while the list loads again. */
let lastSeen = null; // { owner, convs }
onForget(() => (lastSeen = null));

export default function Messages() {
  const { id } = useParams();
  const { user: me } = useAuth();
  const navigate = useNavigate();
  const [convs, setConvs] = useState(() => (lastSeen?.owner === me.id ? lastSeen.convs : null));
  const [listError, setListError] = useState("");
  useEffect(() => {
    if (convs) lastSeen = { owner: me.id, convs };
  }, [convs, me.id]);
  const [newChat, setNewChat] = useState(false);
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [typingIn, setTypingIn] = useState({});
  const [restored, setRestored] = useState(0); // goes up when older messages can be read
  const [muting, setMuting] = useState(null); // the chat someone is choosing how long to mute
  const pages = useRef(1); // how much of the list is loaded
  const [moreChats, setMoreChats] = useState(false);
  const [apart, setApart] = useState(null); // the open chat when the list doesn't have it, or { id, missing }

  const load = useCallback(
    () =>
      conversations()
        .then(async (first) => {
          const cs = [...first];
          let full = first.length >= PAGE_OF_CHATS;
          for (let n = 1; full && n < pages.current; n++) {
            const next = await api(`/conversations?before=${encodeURIComponent(cs.at(-1).last_message_at)}`);
            cs.push(...next);
            full = next.length >= PAGE_OF_CHATS;
          }
          setMoreChats(full);
          await openMessages(me, cs.map((c) => c.last_message).filter(Boolean)).catch(() => {});
          setConvs(cs);
          setListError("");
        })
        // The chats we have stay when a refresh fails.
        .catch((e) => setListError(e.message)),
    [me]
  );
  useEffect(() => {
    load();
    findUnsent(me);
  }, [load, me]);
  useEffect(() => {
    if (!listError) return;
    window.addEventListener("online", load);
    return () => window.removeEventListener("online", load);
  }, [listError, load]);
  useWhen(nextSound(convs || []), load);
  useEffect(() => onRestored(() => { setRestored((n) => n + 1); load(); }), [load]);
  useEffect(() => {
    const timers = {};
    let soon = null;
    const off = live.on((ev) => {
      // A busy group sends many events at once: refresh the list once for all of them.
      if (["message", "read", "unsend", "restore", "edit", "prefs", "cleared", "reconnected"].includes(ev.type)) soon ||= setTimeout(() => { soon = null; load(); }, 250);
      // Someone else in the group may still be writing.
      if (ev.type === "message") setTypingIn((t) => (t[ev.conversation_id] === ev.message.sender?.username ? { ...t, [ev.conversation_id]: null } : t));
      if (ev.type === "typing" && ev.user_id !== me.id) {
        setTypingIn((t) => ({ ...t, [ev.conversation_id]: ev.username || tr("Someone") }));
        clearTimeout(timers[ev.conversation_id]);
        timers[ev.conversation_id] = setTimeout(() => setTypingIn((t) => ({ ...t, [ev.conversation_id]: null })), 4000);
      }
    });
    return () => {
      off();
      clearTimeout(soon);
      Object.values(timers).forEach(clearTimeout);
    };
  }, [load, me.id]);

  const setPrefs = async (c, body) => {
    try {
      const updated = await api(`/conversations/${c.id}/prefs`, { method: "PUT", body });
      setConvs((all) => all.map((x) => (x.id === c.id ? updated : x)));
      load();
      if (body.unread !== undefined) return;
      if (body.muted && updated.muted_until) return toast(tr("Muted until {time}", { time: until(updated.muted_until) }));
      toast(body.pinned === true ? tr("Pinned to the top") : body.pinned === false ? tr("Unpinned") : body.muted ? tr("Muted. It won't count toward your badge") : tr("Unmuted"));
    } catch (e) {
      toast(e.message);
    }
  };

  const setRead = async (c, read) => {
    if (read) return api(`/conversations/${c.id}/read`, { method: "POST" }).then(load).catch((e) => toast(e.message));
    if (c.id === id) navigate("/messages"); // an open chat is read
    setPrefs(c, { unread: true });
  };
  const remove = async (c) => {
    if (!(await deleteChat(c, me))) return;
    setConvs((all) => all.filter((x) => x.id !== c.id));
    if (c.id === id) navigate("/messages");
  };

  // A chat can be missing from the list: deleted earlier and opened again, or quiet for so long that it's further down.
  const listed = convs?.find((c) => c.id === id);
  useEffect(() => {
    if (!id || !convs || convs.some((c) => c.id === id)) return;
    let gone = false;
    api(`/conversations/${id}`)
      .then((c) => gone || setApart(c))
      .catch((e) => gone || setApart((old) => (e.status === 404 || old?.id !== id ? { id, missing: e.status === 404 || e.message } : old)));
    return () => {
      gone = true;
    };
  }, [id, convs]);
  const current = listed || (apart && apart.id === id && !apart.missing ? apart : undefined);
  const needle = q.trim().toLowerCase().replace(/^@/, "");
  const shown = (convs || []).filter((c) => {
    if (filter === "unread" && !isUnread(c)) return false;
    if (filter === "groups" && !c.is_group) return false;
    if (!needle) return true;
    return chatTitle(c, me).toLowerCase().includes(needle) || c.members.some((m) => (m.display_name || "").toLowerCase().includes(needle));
  });
  const inMessages = needle.length > 1 && filter === "all" && convs?.length > 0;
  const unreadChats = (convs || []).filter(isUnread).length;
  const pinned = shown.filter((c) => c.pinned);
  const rest = shown.filter((c) => !c.pinned);
  const row = (c) => <ConvRow key={c.id} c={c} me={me} on={c.id === id} typing={typingIn[c.id]} onPrefs={setPrefs} onMute={setMuting} onRead={setRead} onDelete={remove} />;

  return (
    <div className={id ? "messages has-thread" : "messages"}>
      <aside className="conv-list">
        <div className="conv-head">
          <div>
            <h1>{tr("Messages")}</h1>
            <div className="muted small">@{me.username}</div>
          </div>
          <span className="row gap-s">
            <button className="icon-btn" onClick={() => setNewChat("group")} aria-label={tr("New group")} title={tr("New group")}><Icon name="users" /></button>
            <button className="icon-btn ink" onClick={() => setNewChat("dm")} aria-label={tr("New message")} title={tr("New message")}><Icon name="compose" /></button>
          </span>
        </div>
        <div className="conv-tools">
          <label className="conv-search">
            <Icon name="search" size={16} />
            <input type="search" placeholder={tr("Search chats and messages")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr("Search chats and messages")} />
          </label>
          <div className="conv-filters" role="tablist" aria-label={tr("Which chats")}>
            {FILTERS.map(([k, label]) => (
              <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? "chip on" : "chip"} onClick={() => setFilter(k)}>
                {label}{k === "unread" && unreadChats > 0 && <span className="chip-count">{unreadChats}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="conv-scroll">
          {!needle && <BackupNudge user={me} encrypted={!!convs?.some((c) => c.last_message?.encrypted)} />}
          {convs === null && listError && <LoadError message={listError} onRetry={() => { setListError(""); load(); }} />}
          {convs === null && !listError && Array.from({ length: 6 }, (_, i) => <div key={i} className="conv-skel"><span className="skeleton round" /><span className="grow"><span className="skeleton line" /><span className="skeleton line short" /></span></div>)}
          {convs?.length === 0 && (
            <div className="conv-empty">
              <p className="strong">{tr("No chats yet")}</p>
              <p className="muted small">{tr("Message someone you follow, or start a group.")}</p>
              <button className="btn primary small" onClick={() => setNewChat("dm")}>{tr("New message")}</button>
            </div>
          )}
          {convs?.length > 0 && shown.length === 0 && !inMessages && <p className="muted small pad center">{needle ? tr("No chats match “{q}”.", { q: q.trim() }) : filter === "unread" ? tr("You're all caught up.") : tr("No group chats yet.")}</p>}
          {inMessages && shown.length > 0 && <div className="conv-section">{tr("Chats")}</div>}
          {pinned.length > 0 && !inMessages && <div className="conv-section"><Icon name="pin" size={12} /> {tr("Pinned")}</div>}
          {pinned.map(row)}
          {pinned.length > 0 && rest.length > 0 && !inMessages && <div className="conv-section">{tr("All chats")}</div>}
          {rest.map(row)}
          {moreChats && !inMessages && <button type="button" className="btn small more-chats" onClick={() => { pages.current++; load(); }}>{tr("Show older chats")}</button>}
          {inMessages && (
            <>
              <div className="conv-section">{tr("Messages")}</div>
              <MessageHits me={me} q={q} convs={convs} render={(c) => <ChatAvatar conv={c} me={me} size={40} />} titleOf={(c) => chatTitle(c, me)} />
            </>
          )}
        </div>
      </aside>
      <section className="thread">
        {id && current && <Thread key={`${id} ${restored}`} conv={current} typingName={typingIn[id]} onChanged={load} onPrefs={setPrefs} onMute={setMuting} onDelete={remove} onLeft={() => { load(); navigate("/messages"); }} />}
        {id && !convs && (listError ? <LoadError message={listError} onRetry={() => { setListError(""); load(); }} /> : <ChatSkeleton />)}
        {id && convs && !current && (apart?.id !== id ? <ChatSkeleton /> : apart.missing !== true ? <LoadError message={apart.missing} onRetry={load} /> : <div className="center muted pad">{tr("This chat doesn't exist or you left it.")}</div>)}
        {!id && (
          <div className="thread-empty">
            <div className="empty-art" aria-hidden="true">
              <span className="b1">{tr("Hey! Are you around?")}</span>
              <span className="b2">{tr("Yes, just got back 👋")}</span>
            </div>
            <h2>{tr("Talk to real people")}</h2>
            <p className="muted">{tr("Every message here is from a person. Send photos, voice notes, GIFs and stickers to a friend or a group.")}</p>
            <div className="row gap center-row"><button className="btn primary" onClick={() => setNewChat("dm")}>{tr("Send message")}</button><button className="btn" onClick={() => setNewChat("group")}>{tr("New group")}</button></div>
          </div>
        )}
      </section>
      {muting && <MuteModal title={chatTitle(muting, me)} onMute={(change) => setPrefs(muting, change)} onClose={() => setMuting(null)} />}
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
      onCreated(await api("/conversations", { method: "POST", once: true, body: { usernames: picked.map((u) => u.username), title: group ? title.trim() : "" } }));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const list = results ?? suggested;
  const canStart = group ? picked.length >= 2 : picked.length === 1;
  return (
    <Modal
      title={group ? tr("New group") : tr("New message")}
      onClose={onClose}
      footer={
        <div className="stack">
          {group && (
            <input placeholder={picked.length >= 2 ? tr("Name the group (optional)") : tr("Pick at least 2 people")} value={title} maxLength={60} disabled={picked.length < 2} onChange={(e) => setTitle(e.target.value)} />
          )}
          <button className="btn primary" disabled={!canStart || busy} onClick={start}>
            {group ? (picked.length >= 2 ? tr("Create group with {n}", { n: picked.length }) : tr("Create group")) : tr("Chat")}
          </button>
          {error && <p role="alert" className="error small">{error}</p>}
        </div>
      }
    >
      <div className="newchat">
        <div className="seg full">
          <button type="button" aria-pressed={!group} className={!group ? "on" : ""} onClick={() => { setGroup(false); setPicked(picked.slice(0, 1)); }}><Icon name="messages" size={16} /> {tr("Message")}</button>
          <button type="button" aria-pressed={group} className={group ? "on" : ""} onClick={() => setGroup(true)}><Icon name="users" size={16} /> {tr("Group")}</button>
        </div>
        <div className="to-field">
          <span className="muted">{tr("To:")}</span>
          {picked.map((u) => (
            <span key={u.id} className="to-chip">
              <Avatar user={u} size={20} /> {u.username}
              <button type="button" aria-label={tr("Remove {name}", { name: u.username })} onClick={() => setPicked(picked.filter((x) => x.id !== u.id))}><Icon name="close" size={12} /></button>
            </span>
          ))}
          <input autoFocus placeholder={tr("Search name or @username")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="tiny muted section-label" role="status">{results ? trn(results.length, "{n} person", "{n} people") : tr("People you follow")}</div>
        <div className="people-list">
          {list.map((u) => (
            <button type="button" key={u.id} aria-pressed={isPicked(u)} className={isPicked(u) ? "person on" : "person"} onClick={() => toggle(u)}>
              <Avatar user={u} size={44} />
              <span className="grow">
                <span className="strong">{u.display_name || u.username}<HumanBadge user={u} size={13} /></span>
                <span className="muted small">@{u.username}{u.is_private ? ` · ${tr("private")}` : ""}</span>
              </span>
              <span className={group ? "pick-box" : "pick-dot"} aria-hidden="true">{isPicked(u) && <Icon name="check" size={14} stroke={3} />}</span>
            </button>
          ))}
          {results?.length === 0 && <p className="muted small pad">{tr("No one matches “{q}”.", { q })}</p>}
          {!results && suggested.length === 0 && <p className="muted small pad">{tr("Search for anyone by name or username.")}</p>}
        </div>
      </div>
    </Modal>
  );
}

/** The story a message replies or reacts to, shown above the bubble. */
function StoryRef({ story, mine, reaction }) {
  const name = story.author;
  const theirs = name ? (reaction ? tr("Reacted to @{name}'s story", { name }) : tr("Replied to @{name}'s story", { name })) : reaction ? tr("Reacted to their story") : tr("Replied to their story");
  return (
    <div className={mine ? "story-ref mine" : "story-ref"}>
      <span className="tiny muted">{mine ? theirs : reaction ? tr("Reacted to your story") : tr("Replied to your story")}</span>
      {story.unavailable ? (
        <div className="story-ref-gone tiny muted">{tr("Story unavailable")}</div>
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
  const time = d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return tr("Today {time}", { time });
  if (d.toDateString() === yesterday.toDateString()) return tr("Yesterday {time}", { time });
  if (today - d < 6 * 86_400_000) return `${d.toLocaleDateString(locale, { weekday: "long" })} ${time}`;
  return `${d.toLocaleDateString(locale, { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" })}, ${time}`;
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

/** Set once someone has held a message, so the tip about it stops. */
const HOLD_KNOWN = "chat:hold-known";
const QUICK_REACTIONS = ["❤️", "😂", "😮", "😢", "😡", "👍", "🔥", "🙌"];

function describe(m) {
  if (m.deleted) return tr("Message unsent");
  if (m.encrypted && m.e2ee !== "ok") return tr("Encrypted message");
  if (m.kind === "text") return m.body;
  return { image: tr("Photo"), video: tr("Video"), gif: "GIF", voice: tr("Voice message"), post: tr("Shared post"), sticker: m.attachment_url ? tr("Sticker") : m.body }[m.kind] || tr("Message");
}

/** Scrolls to a message and lights it up. False when it isn't loaded. */
function showMessage(id, behavior = glide()) {
  const el = document.getElementById(`msg-${id}`);
  if (!el) return false;
  el.scrollIntoView({ behavior, block: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  return true;
}

function ReplyQuote({ r, mine, meName, source, onJump }) {
  const who = r.sender === meName ? tr("yourself") : r.sender ? `@${r.sender}` : tr("a message");
  return (
    <button type="button" className={mine ? "reply-quote mine" : "reply-quote"} onClick={() => onJump(r.id)}>
      <span className="tiny muted"><Icon name="reply" size={12} /> {mine ? tr("You replied to {who}", { who }) : tr("Replied to {who}", { who })}</span>
      <span className="reply-quote-body">{r.deleted ? <i>{tr("Message unsent")}</i> : describe(source || r)}</span>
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
            aria-label={tr("{emoji} from {names}", { emoji: g.emoji, names: g.people.map((p) => (p.user_id === meId ? tr("you") : p.username)).join(", ") })}
            aria-pressed={mineToo}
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

/** A call in the chat history. Tap to call back. */
function CallLog({ m, me, onCall }) {
  let c = {};
  try {
    c = JSON.parse(m.body);
  } catch {
    /* old entry */
  }
  const mine = m.sender?.id === me.id;
  const missed = c.status === "missed" || c.status === "declined";
  if (c.group) {
    // Nobody was called in person, so it's a line of the chat and not one person's message.
    return (
      <div className="call-log group">
        <span className="call-log-icon"><Icon name={c.kind === "video" ? "videoCam" : "phone"} size={18} /></span>
        <span className="grow">
          <span className="strong small">{callText(m, me)}</span>
          <span className="tiny muted">{mine ? tr("You started it") : tr("{name} started it", { name: m.sender?.username })} · {new Date(m.created_at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}</span>
        </span>
      </div>
    );
  }
  const icon = missed && !mine ? "phoneMissed" : mine ? "phoneOut" : "phoneIn";
  return (
    <div className={`call-log${mine ? " mine" : ""}${missed ? " missed" : ""}`}>
      <span className="call-log-icon"><Icon name={c.kind === "video" ? "videoCam" : icon} size={18} /></span>
      <span className="grow">
        <span className="strong small">{callText(m, me)}</span>
        <span className="tiny muted">{new Date(m.created_at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}</span>
      </span>
      {onCall && <button type="button" className="btn small" onClick={() => onCall(c.kind === "video" ? "video" : "audio")}>{tr("Call back")}</button>}
    </div>
  );
}

function Bubble({ m, mine, showName, pos = "single", footer, onUnsend, onReport, onReply, onReact, onEdit, onForward, me, replySource, e2eeChat, onCall, onJump }) {
  const [picking, setPicking] = useState(false);
  const [allEmoji, setAllEmoji] = useState(false);
  const [viewing, setViewing] = useState(null);
  const [sheet, setSheet] = useState(false);
  const wrap = useRef(null);
  const canAct = !m.deleted && !m.pending && m.kind !== "system" && m.kind !== "call";
  const openSheet = () => {
    localStorage.setItem(HOLD_KNOWN, "1");
    setSheet(true);
  };
  const hold = useLongPress(openSheet, canAct);
  const swipe = useSwipe(() => onReply(m), canAct);
  // The reactions open above the message, so the keyboard goes up to them and comes back.
  const bar = useRef(null);
  const reactButton = useRef(null);
  useEffect(() => {
    if (!picking || !byKeyboard()) return;
    const from = reactButton.current;
    bar.current?.querySelector("button")?.focus({ preventScroll: true });
    return () => from?.isConnected && from.focus({ preventScroll: true });
  }, [picking]);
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
  if (m.kind === "call") return <CallLog m={m} me={me} onCall={onCall} />;
  const caption = !m.deleted && ["image", "video"].includes(m.kind) && m.body;
  const body = m.deleted ? (
    <span className="muted"><i>{tr("Message unsent")}</i></span>
  ) : m.encrypted && m.e2ee !== "ok" ? (
    <span className="muted e2ee-failed"><Icon name="e2ee" size={14} /> <i>{m.e2eeNote || tr("Decrypting…")}</i></span>
  ) : m.kind === "text" ? (
    <span className="pre"><MessageText text={m.body} /></span>
  ) : m.kind === "sticker" ? (
    m.attachment_url ? <img src={m.attachment_url} alt={tr("Sticker")} className="sticker-img" loading="lazy" /> : <span className="sticker-big">{m.body}</span>
  ) : m.media && m.kind === "image" ? (
    <SealedPhoto m={m} caption={caption} />
  ) : m.media && m.kind === "video" ? (
    <SealedVideo m={m} caption={caption} />
  ) : m.media && m.kind === "voice" ? (
    <SealedVoice m={m} />
  ) : m.kind === "gif" || m.kind === "image" ? (
    <button type="button" className="media-open" onClick={() => setViewing("image")} aria-label={tr("Open photo")}>
      <img src={m.attachment_url} alt="" className="msg-img" loading="lazy" />
    </button>
  ) : m.kind === "video" ? (
    <button type="button" className="media-open" onClick={() => setViewing("video")} aria-label={tr("Play video")}>
      <video src={firstFrame(m.attachment_url)} className="msg-img" preload="metadata" muted playsInline />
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
      <span className="muted small">{m.postFailed ? tr("Couldn't load this post") : tr("This post is unavailable")}</span>
    )
  ) : null;
  const unread = m.encrypted && m.e2ee !== "ok";
  const jumbo = !m.deleted && m.kind === "text" && EMOJI_ONLY.test(m.body.trim());
  const plain = !unread && ((!m.deleted && ["sticker", "gif", "image", "video", "post"].includes(m.kind) && !caption) || jumbo);
  // One list of actions for the "…" menu (mouse) and the sheet (touch).
  const actions = [
    { label: tr("Reply"), icon: "reply", onClick: () => onReply(m) },
    canForward(m) && { label: tr("Forward"), icon: "send", onClick: () => onForward(m) },
    mine && canEdit(m) && { label: tr("Edit"), icon: "pen", onClick: () => onEdit(m) },
    ["text", "image", "video"].includes(m.kind) && m.body && !unread && { label: tr("Copy text"), icon: "copy", onClick: async () => toast((await copyText(m.body)) ? tr("Copied") : tr("Couldn't copy that")) },
    mine && { label: tr("Unsend"), icon: "trash", danger: true, onClick: () => onUnsend(m) },
    !mine && { label: tr("Report"), icon: "flag", danger: true, onClick: () => onReport(m) },
  ];
  const showAvatar = !mine && (pos === "last" || pos === "single");
  const myReaction = m.reactions?.find((r) => r.user_id === me.id)?.emoji;
  const toggle = (emoji) => {
    setPicking(false);
    onReact(m, myReaction === emoji ? null : emoji);
  };
  return (
    <div id={`msg-${m.id}`} ref={wrap} {...swipe} className={`msg pos-${pos}${mine ? " mine" : ""}${m.reactions?.length ? " has-reactions" : ""}`}>
      {!mine && (showAvatar ? <Link to={`/${m.sender?.username}`} className="plain msg-avatar" tabIndex={-1} aria-hidden="true"><Avatar user={m.sender} size={28} /></Link> : <span className="msg-avatar-gap" />)}
      <div className="msg-col">
        {/* Others see who wrote it by the side it's on. */}
        {showName && !mine ? <div className="tiny muted">{m.sender?.username}</div> : <span className="sr-only">{mine ? tr("You") : m.sender?.username}, {new Date(m.created_at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}:</span>}
        {m.forwarded && !m.deleted && <span className="tiny muted msg-forwarded"><Icon name="send" size={12} /> {tr("Forwarded")}</span>}
        {m.reply_to && <ReplyQuote r={m.reply_to} mine={mine} meName={me.username} source={replySource} onJump={onJump} />}
        {m.story && !m.deleted && <StoryRef story={m.story} mine={mine} reaction={m.kind === "sticker"} />}
        <div className="bubble-wrap">
          {picking && (
            <div className="react-bar" ref={bar} role="group" aria-label={tr("React")}>
              {QUICK_REACTIONS.map((e, i) => (
                <button key={e} type="button" style={{ animationDelay: `${i * 22}ms` }} className={myReaction === e ? "on" : ""} aria-label={tr("React {emoji}", { emoji: e })} aria-pressed={myReaction === e} onClick={() => toggle(e)}>{e}</button>
              ))}
              <button type="button" className="react-more" aria-label={tr("More emoji")} onClick={() => setAllEmoji(true)}><Icon name="plus" size={16} /></button>
            </div>
          )}
          <div
            {...hold}
            className={`bubble${plain ? " plain-bubble" : ""}${jumbo ? " jumbo" : ""}`}
            title={new Date(m.created_at).toLocaleString(locale)}
            onDoubleClick={() => canAct && toggle("❤️")}
          >
            {body}
            {caption && <div className="msg-caption pre">{caption}</div>}
            {m.edited_at && !m.deleted && <span className="msg-edited" title={new Date(m.edited_at).toLocaleString(locale)}>{tr("Edited")}</span>}
            {e2eeChat && !m.deleted && !m.encrypted && (
              <span className="not-e2ee" title={tr("Not end-to-end encrypted. This was sent before encryption was on, or from an older app.")} aria-label={tr("Not end-to-end encrypted")}><Icon name="unlocked" size={11} /></span>
            )}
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
      {!m.deleted && !m.pending && (
        <div className="msg-actions">
          <button type="button" ref={reactButton} className="icon-btn" aria-label={tr("React")} aria-expanded={picking} onClick={() => setPicking(!picking)}><Icon name="smile" size={18} /></button>
          <button type="button" className="icon-btn" aria-label={tr("Reply")} onClick={() => onReply(m)}><Icon name="reply" size={18} /></button>
          <Menu items={actions} />
        </div>
      )}
      {canAct && <button type="button" className="msg-options" onClick={openSheet}>{tr("Message options")}</button>}
      {sheet && <MessageSheet preview={describe(m)} reactions={QUICK_REACTIONS} myReaction={myReaction} onReact={toggle} actions={actions} onClose={() => setSheet(false)} />}
    </div>
  );
}

/** Under a message that's on its way. Most are there before anyone could read this, so it comes in late. */
function OnItsWay({ entry, onRetry, onDelete }) {
  if (entry.state === "sending") return <div className="receipt tiny muted late">{tr("Sending…")}</div>;
  if (entry.state === "waiting") return <div className="receipt tiny muted" role="status">{tr("Waiting for a connection. It's sent by itself")}</div>;
  return (
    <div className="receipt tiny error" role="alert">
      {tr("Not sent")}{" · "}
      <button type="button" className="linkish" onClick={onRetry}>{tr("Try again")}</button>{" · "}
      <button type="button" className="linkish" onClick={onDelete}>{tr("Delete")}</button>
    </div>
  );
}

/** One line on what's end-to-end encrypted in this chat. */
function E2eeNote({ conv, keys }) {
  if (!keys) return null;
  const without = withoutKeys(keys);
  const waiting = namesOf(conv, without);
  if (keys.end_to_end) {
    return (
      <p className="e2ee-note on">
        <Icon name="e2ee" size={14} /> <span>{tr("Messages, photos, voice notes and calls are end-to-end encrypted. Only people in this chat can open them.")}{waiting && " "}{waiting && tr("{waiting} can't read along until they open the app.", { waiting })}</span>
      </p>
    );
  }
  return <p className="e2ee-note"><Icon name="unlocked" size={14} /> <span>{trn(Math.max(1, without.length), "Not end-to-end encrypted yet: {name} hasn't opened an up-to-date app.", "Not end-to-end encrypted yet: {name} haven't opened an up-to-date app.", { name: waiting || tr("someone here") })}</span></p>;
}

/** "@ann, @bo and 2 others" from user ids. */
function namesOf(conv, ids) {
  const names = conv.members.filter((m) => ids.includes(m.id)).map((m) => `@${m.username}`);
  if (names.length <= 1) return names[0] || "";
  if (names.length <= 3) return tr("{names} and {last}", { names: names.slice(0, -1).join(", "), last: names.at(-1) });
  return tr("{names} and {n} others", { names: names.slice(0, 2).join(", "), n: names.length - 2 });
}

/** The top of a chat: who you're talking to, before the first message. */

function ChatIntro({ conv, me, keys }) {
  const other = !conv.is_group && others(conv, me)[0];
  return (
    <div className="chat-intro">
      <ChatAvatar conv={conv} me={me} size={88} />
      <h2>{other ? other.display_name || other.username : chatTitle(conv, me)}{other && <HumanBadge user={other} size={16} />}</h2>
      {other ? (
        <>
          <div className="muted small">@{other.username}</div>
          <Link to={`/${other.username}`} className="btn small">{tr("View profile")}</Link>
        </>
      ) : (
        <div className="muted small">{tr("{n} people", { n: conv.members.length })} · {others(conv, me).map((m) => m.username).slice(0, 4).join(", ")}{conv.members.length > 5 ? "…" : ""}</div>
      )}
      <E2eeNote conv={conv} keys={keys} />
    </div>
  );
}

/** Up to 5 messages before a reported one, for people who want to show what led to it. */
function leadingTo(items, reported) {
  const at = items.findIndex((m) => m.id === reported.id);
  return items
    .slice(0, Math.max(at, 0))
    .filter((m) => !m.deleted && !["system", "call"].includes(m.kind) && (!m.encrypted || m.messageKey))
    .slice(-5)
    .map((m) => ({ id: m.id, message_key: m.messageKey }));
}

/** A one-to-one call this person answered or declined: nothing new to them, unlike a missed one. */
function wasThere(m) {
  if (m.kind !== "call") return false;
  try {
    const c = JSON.parse(m.body);
    return !c.group && c.status !== "missed";
  } catch {
    return false;
  }
}

/** What stays of a message after it's unsent. */
const emptied = (m) => ({ ...m, deleted: true, body: "", attachment_url: null, media: undefined, messageKey: undefined });

const laterThan = (a, b) => !b || new Date(a.created_at) - new Date(b.created_at) > 0 || (a.created_at === b.created_at && a.id > b.id);

/** The messages of a chat. Drawn again only when one of these changes, not for every letter typed below. */
const MessageList = memo(function MessageList({ items, waiting, chatId, isGroup, me, endToEnd, receiptFor, receipt, canCall, newFrom, on }) {
  const byId = new Map(items.map((m) => [m.id, m]));
  return layout([...items, ...waiting]).map(({ m, pos, breakBefore }) => (
    <Fragment key={m.id}>
      {breakBefore && <div className="time-break"><span>{stamp(m.created_at)}</span></div>}
      {m.id === newFrom && <div className="new-line" role="separator"><span>{tr("New messages")}</span></div>}
      <Bubble
        m={m}
        pos={pos}
        mine={m.sender?.id === me.id}
        showName={isGroup && (pos === "first" || pos === "single")}
        footer={m.pending ? <OnItsWay entry={m.pending} onRetry={() => tryAgain(me, chatId, m.id).catch(on.failed)} onDelete={() => throwAway(me, chatId, m.id)} /> : m.id === receiptFor ? <div className="receipt tiny muted">{receipt}</div> : null}
        replySource={m.reply_to ? byId.get(m.reply_to.id) : undefined}
        e2eeChat={endToEnd}
        onCall={canCall ? on.call : undefined}
        onUnsend={on.unsend}
        onReport={on.report}
        onReply={on.reply}
        onJump={on.jump}
        onReact={on.react}
        onEdit={on.edit}
        onForward={on.forward}
        me={me}
      />
    </Fragment>
  ));
});

function Thread({ conv, onChanged, onPrefs, onMute, onDelete, onLeft }) {
  const { user: me } = useAuth();
  const [items, setItems] = useState([]); // oldest first
  const [next, setNext] = useState(undefined);
  // Set while an older part of the chat is on screen and newer messages aren't loaded.
  const [newer, showNewer] = useState(null);
  const newerRef = useRef(null);
  const setNewer = (cursor) => showNewer((newerRef.current = cursor || null));
  const newest = useRef(conv.last_message); // the last message this tab knows of, on screen or not
  const [findIn, setFindIn] = useState(false);
  const place = useLocation();
  const target = new URLSearchParams(place.search).get("m"); // a search result to open at
  const [text, setText] = useState("");
  const [picker, setPicker] = useState(null);
  const [typing, setTyping] = useState(null);
  const [info, setInfo] = useState(false);
  const [reporting, setReporting] = useState(null);
  const [error, setError] = useState("");
  const [replyTo, setReplyTo] = useState(null);
  const [editing, setEditing] = useState(null); // the message being changed in the box below
  const setAside = useRef(""); // what was in the box before that
  const [forwarding, setForwarding] = useState(null);
  const does = useRef({}); // what this chat can do and is doing now, for what's called later
  const [news, setNews] = useState(null); // { from, to }: what was sent since the last visit
  const [pending, setPending] = useState([]); // photos and videos waiting to be sent
  const [recording, setRecording] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef(null);
  const input = useRef(null);
  const scroller = useRef(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const lastTyping = useRef(0);
  const outbox = useOutbox(conv.id); // sent here, but not at the server yet
  const unseen = useRef(false); // something arrived while this tab was in the background
  const [loadError, setLoadError] = useState("");
  const [fresh, setFresh] = useState(0); // messages that arrived while you were scrolled up
  const [away, setAway] = useState(false);
  const [keys, setKeys] = useState(null); // who has encryption keys; null while loading
  const [keyNotice, setKeyNotice] = useState([]); // ids of people with a new device
  const [keysVersion, setKeysVersion] = useState(0);
  const callState = useCall();
  const memberIds = conv.members.map((m) => m.id).sort().join();
  useEffect(() => {
    let gone = false;
    myDevice(me)
      .then(() => chatKeys(conv.id, { fresh: true }))
      .then((k) => {
        if (gone) return;
        setKeys(k);
        const changed = changedKeys(me.id, k);
        if (changed.length) setKeyNotice((old) => [...new Set([...old, ...changed])]);
      })
      // Unknown isn't "not encrypted": sending asks for the keys again and fails if it can't.
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [conv.id, memberIds, me, keysVersion]);
  useEffect(
    () =>
      live.on((ev) => {
        // While the connection was down, nobody told us about new keys.
        if (ev.type === "keys" || ev.type === "reconnected") {
          forgetAllKeys();
          if (!ev.user_id || memberIds.includes(ev.user_id)) setKeysVersion((v) => v + 1);
        }
        // "added @bo", "left the group": the next message must be sealed for the new set.
        if (ev.type === "message" && ev.conversation_id === conv.id && ev.message.kind === "system") forgetChatKeys(conv.id);
      }),
    [conv.id, memberIds]
  );
  const groupCall = useGroupCall((s) => s.chats[conv.id]);
  const inGroupCall = useGroupCall((s) => s.phase === "joining" || s.phase === "in");
  const liveCall = conv.is_group && groupCall && !groupCall.ended_at ? groupCall : null;
  const canCall = !inGroupCall && (callState.phase === "idle" || callState.phase === "ended");
  useEffect(() => {
    if (conv.is_group) checkChat(conv.id);
  }, [conv.id, conv.is_group]);
  const call = async (kind) => {
    try {
      if (!conv.is_group) return await startCall(me, conv, kind);
      if (!liveCall && conv.members.length <= 12) {
        const n = conv.members.length - 1;
        const ok = await ask(kind === "video" ? tr("Start a video call?") : tr("Start a voice call?"), { body: trn(n, "This rings {n} person in {chat}.", "This rings {n} people in {chat}.", { chat: chatTitle(conv, me) }), confirm: tr("Call|ring") });
        if (!ok) return;
      }
      const note = await joinGroupCall(me, conv, liveCall?.kind || kind, { camera: kind === "video" });
      if (note) toast(note);
    } catch (e) {
      toast(e.message);
    }
  };
  // Opening a message takes a moment. When it's unsent meanwhile, it must not show up after all.
  const gone = useRef(new Set());
  /** A message that was unsent and brought back, or changed, takes its place again. */
  const putBack = useCallback(
    (m) =>
      openInFull(me, [m])
        .catch(() => {})
        .then(() => {
          if (gone.current.has(m.id)) return;
          setItems((old) =>
            old.map((x) => {
              if (x.id === m.id) return x.edited_at && !(new Date(m.edited_at) >= new Date(x.edited_at)) && !x.unsure ? x : m;
              return x.reply_to?.id === m.id ? { ...x, reply_to: { ...x.reply_to, body: m.body, e2ee: m.e2ee, deleted: false } } : x;
            })
          );
          setReplyTo((r) => (r?.id === m.id ? m : r));
        }),
    [me]
  );
  /** Takes a message that was unsent off the screen, and out of the replies to it. */
  const takeAway = useCallback((id) => {
    gone.current.add(id);
    setItems((old) => old.map((x) => (x.id === id ? emptied(x) : x.reply_to?.id === id ? { ...x, reply_to: { ...x.reply_to, deleted: true } } : x)));
    setReplyTo((r) => (r?.id === id ? null : r));
    if (does.current.editing?.id === id) does.current.stopEdit();
  }, []);
  const bringBack = useCallback((m) => {
    gone.current.delete(m.id);
    return putBack(m);
  }, [putBack]);
  // Opening sealed reactions takes a moment: a list that's older than one on its way is dropped.
  const reactionTurns = useRef(new Map());
  const reactionTurn = useCallback((id) => {
    const turn = (reactionTurns.current.get(id) || 0) + 1;
    reactionTurns.current.set(id, turn);
    return turn;
  }, []);
  const showReactions = useCallback((id, turn, reactions) => {
    if (reactionTurns.current.get(id) === turn) setItems((old) => old.map((x) => (x.id === id ? { ...x, reactions } : x)));
  }, []);
  /** Gets a page: { before }, { after }, { around: message id }, or the newest. */
  const fetchPage = useCallback(
    async (where) => {
      const r = await api(`/conversations/${conv.id}/messages?${new URLSearchParams(where)}`);
      await openInFull(me, r.items).catch(() => {});
      return r;
    },
    [conv.id, me]
  );
  const merge = (page) =>
    setItems((old) => {
      // Older pages, live messages that arrived meanwhile and a refresh all end up in order.
      const have = new Set(page.map((m) => m.id));
      return [...page, ...old.filter((m) => !have.has(m.id))].sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || (a.id < b.id ? -1 : 1));
    });
  const loadOlder = useCallback(
    async (cursor) => {
      const r = await fetchPage(cursor ? { before: cursor } : {});
      merge(r.items);
      // The newest page says nothing about how far back we already are.
      setNext((now) => (cursor || now === undefined ? r.next_cursor : now));
    },
    [fetchPage]
  );

  // Newer messages aren't loaded while an older part is on screen; scrolling down gets them.
  const latest = useCallback(() => (newerRef.current ? Promise.resolve() : loadOlder().then(() => setLoadError("")).catch((e) => setLoadError(e.message))), [loadOlder]);

  /** With an older part on screen, says how many messages came while the connection was down. */
  const countMissed = useCallback(async () => {
    const { items: page } = await fetchPage({});
    const missed = page.filter((m) => m.sender?.id !== me.id && laterThan(m, newest.current)).length;
    if (page[0] && laterThan(page[0], newest.current)) newest.current = page[0];
    if (missed && newerRef.current) setFresh((n) => n + missed);
  }, [fetchPage, me.id]);

  const gettingNewer = useRef(false);
  const loadNewer = async () => {
    const cursor = newerRef.current;
    if (!cursor || gettingNewer.current) return;
    gettingNewer.current = true;
    try {
      const r = await fetchPage({ after: cursor });
      if (newerRef.current !== cursor) return; // jumped somewhere else meanwhile
      merge(r.items);
      setNewer(r.newer_cursor);
      if (!r.newer_cursor) await latest(); // what arrived while this page was loading
    } catch {
      /* scrolling down again retries */
    } finally {
      gettingNewer.current = false;
    }
  };

  const [jumpTo, setJumpTo] = useState(null); // scrolled to once it's on screen
  /** Opens the chat at one message, loading that part if needed. */
  const goTo = async (id) => {
    stick.current = false;
    if (showMessage(id)) return;
    try {
      const r = await fetchPage({ around: id });
      setNewer(r.newer_cursor);
      setItems([...r.items].reverse());
      setNext(r.next_cursor);
      setJumpTo(id);
      setLoadError("");
      if (!r.newer_cursor) latest();
    } catch (e) {
      toast(e.message);
      if (!items.length) {
        stick.current = true;
        latest();
      }
    }
  };
  useLayoutEffect(() => {
    if (jumpTo && showMessage(jumpTo, "instant")) setJumpTo(null);
  }, [jumpTo, items]);

  const toBottom = async () => {
    setFresh(0);
    if (newerRef.current) {
      try {
        const r = await fetchPage({});
        stick.current = true;
        setNewer(null);
        setItems([...r.items].reverse());
        setNext(r.next_cursor);
        latest(); // what arrived while this page was loading
      } catch (e) {
        toast(e.message);
      }
      return;
    }
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: glide() });
  };

  /** Only counts as seen while the chat is really on screen. */
  const markRead = useCallback(() => {
    if (document.visibilityState !== "visible") return void (unseen.current = true);
    unseen.current = false;
    return api(`/conversations/${conv.id}/read`, { method: "POST" }).catch(() => {});
  }, [conv.id]);

  useEffect(() => {
    if (!target) {
      stick.current = true;
      latest();
    }
    const read = () =>
      markRead()?.then((r) => {
        if (r?.from) setNews(r);
        onChanged();
      });
    read();
    const back = () => document.visibilityState === "visible" && unseen.current && read();
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.id]);
  useEffect(() => {
    if (target) goTo(target);
    // A new key means the link was followed again, even to the same message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, place.key]);

  useEffect(
    () =>
      live.on((ev) => {
        if (ev.type === "reconnected") {
          gone.current.clear(); // some may be back since
          // Messages sent while the connection was down never reached this tab.
          if (newerRef.current) countMissed().catch(() => {});
          else latest();
          markRead();
        }
        if (ev.conversation_id !== conv.id) return;
        if (ev.type === "message") {
          const counted = !laterThan(ev.message, newest.current);
          if (!counted) newest.current = ev.message;
          // Your own message can be back here before the answer to sending it.
          (ev.message.sender?.id === me.id ? settled(conv.id) : Promise.resolve())
            .then(() => openInFull(me, [ev.message]))
            .catch(() => {})
            // With an older part on screen it would leave a hole; it loads when you scroll down.
            .then(() => {
              const m = ev.message;
              if (m.sender?.id !== me.id && !gone.current.has(m.id)) announce(m.kind === "system" ? m.body : m.kind !== "call" && `${m.sender?.username}: ${describe(m)}`);
            })
            .then(() => newerRef.current || setItems((old) => (old.some((m) => m.id === ev.message.id) ? old : [...old, gone.current.has(ev.message.id) ? emptied(ev.message) : ev.message])));
          setTyping((now) => (now?.username === ev.message.sender?.username ? null : now));
          if (!stick.current && !counted && ev.message.sender?.id !== me.id) setFresh((n) => n + 1);
          if (ev.message.sender?.id !== me.id) markRead();
        }
        if (ev.type === "reaction") {
          const turn = reactionTurn(ev.message_id);
          openReactions(me, conv.id, ev.message_id, ev.reactions).then((list) => showReactions(ev.message_id, turn, list));
        }
        if (ev.type === "unsend") takeAway(ev.message_id);
        if (ev.type === "restore") bringBack(ev.message);
        if (ev.type === "edit") putBack(ev.message);
        if (ev.type === "cleared") {
          setItems([]);
          setNext(null);
          setNewer(null);
          setNews(null);
          setFresh(0);
          setReplyTo(null);
          if (does.current.editing) does.current.stopEdit();
        }
        if (ev.type === "typing" && ev.user_id !== me.id) {
          setTyping(conv.members.find((m) => m.id === ev.user_id) || { username: ev.username || tr("Someone") });
          clearTimeout(setTyping.t);
          setTyping.t = setTimeout(() => setTyping(null), 4000);
        }
      }),
    [conv.id, conv.members, me, latest, countMissed, markRead, putBack, takeAway, bringBack, reactionTurn, showReactions]
  );

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, outbox, typing, keys, next]);

  // Where to start reading. Only once everything before it is known, or older news would be missed.
  const newFrom = useMemo(() => {
    if (!news) return null;
    const [from, to] = [new Date(news.from), new Date(news.to)];
    const at = items.findIndex((m) => m.sender && m.sender.id !== me.id && !wasThere(m) && new Date(m.created_at) > from && new Date(m.created_at) <= to);
    return at > 0 || (at === 0 && next === null) ? items[at].id : null;
  }, [news, items, next, me.id]);
  useLayoutEffect(() => {
    const el = scroller.current;
    const line = newFrom && !target && el?.querySelector(".new-line");
    if (!line) return;
    const above = line.getBoundingClientRect().top - el.getBoundingClientRect().top;
    if (above >= 0) return; // it's on screen with the newest message
    stick.current = false;
    el.scrollTop += above - 48;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newFrom]);

  // The newest message stays in view when the chat gets shorter (a phone's keyboard, a banner
  // above it) or its introduction at the top gets longer.
  const empty = items.length === 0;
  useEffect(() => {
    const el = scroller.current;
    const seen = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    seen.observe(el);
    if (el.firstElementChild) seen.observe(el.firstElementChild);
    return () => seen.disconnect();
  }, [empty, next]);

  const onScroll = (e) => {
    const el = e.currentTarget;
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // Only scrolling up lets go of the newest message. The page growing below doesn't.
    const up = el.scrollTop < lastTop.current;
    lastTop.current = el.scrollTop;
    stick.current = !newerRef.current && (nearEnd || (stick.current && !up));
    if (nearEnd) loadNewer();
    if (stick.current && fresh) setFresh(0);
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 400);
    if (el.scrollTop < 60 && next) {
      const before = el.scrollHeight;
      const cursor = next;
      setNext(null);
      loadOlder(cursor)
        .then(() => requestAnimationFrame(() => (el.scrollTop = el.scrollHeight - before)))
        .catch(() => setNext(cursor)); // scrolling up again retries
    }
  };

  /** Shows a message the server has now. */
  const arrived = useCallback(
    async (m) => {
      await openInFull(me, [m]).catch(() => {});
      if (!newerRef.current) setItems((old) => (old.some((x) => x.id === m.id) ? old : [...old, gone.current.has(m.id) ? emptied(m) : m]));
    },
    [me]
  );
  useEffect(() => onSent((chat, m) => chat === conv.id && arrived(m)), [conv.id, arrived]);

  /**
   * Sends one message. It's on screen at once, and waits when there's no connection. Resolves to
   * false (with the reason shown) when the server refuses it. `show` is what it looks like meanwhile.
   */
  const send = async (msg, show) => {
    setError("");
    setNews(null);
    if (isUnread(conv)) markRead()?.then(onChanged); // such as marked as unread on another device
    if (newerRef.current) toBottom();
    else stick.current = true;
    const reply = replyTo;
    setReplyTo(null);
    const quote = reply && { id: reply.id, sender: reply.sender?.username, kind: reply.kind, body: reply.body };
    try {
      await post(me, conv.id, reply ? { ...msg, reply_to: reply.id } : msg, { kind: msg.kind, body: msg.body || "", reply_to: quote, ...show });
      onChanged();
      return true;
    } catch (e) {
      setError(e.message);
      setReplyTo((now) => now || reply);
      return false;
    }
  };

  const sending = useRef(new Map()); // uploads in flight, so removing one cancels it
  const startPending = (item) => {
    const patch = (p) => setPending((all) => all.map((x) => (x.key === item.key ? { ...x, ...p } : x)));
    const ctrl = new AbortController();
    sending.current.set(item.key, ctrl);
    patch({ error: "", u: { phase: "preparing", progress: 0 } });
    const options = { signal: ctrl.signal, onUpdate: (u) => patch({ u }) };
    // Encrypted chats get a file only the people in it can open.
    shouldEncrypt(me, conv.id)
      .then((on) => (on ? uploadSealed(item.file, options).then((sealed) => patch({ sealed, media: null, u: null })) : upload(item.file, options).then((media) => patch({ media, sealed: null, u: null }))))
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
  const done = (p) => p.media || p.sealed;
  const ready = editing ? !!text.trim() || editing.kind !== "text" : pending.length ? pending.every((p) => done(p) || p.error) && pending.some(done) : !!text.trim();
  const startEdit = (m) => {
    if (!editing) setAside.current = text;
    setReplyTo(null);
    setPicker(null);
    setEditing(m);
    setText(m.body);
    input.current?.focus();
  };
  const stopEdit = () => {
    setEditing(null);
    setText(setAside.current);
  };
  /** Shows the new words at once, and the old ones again if the server doesn't take them. */
  const saveEdit = async () => {
    const m = editing;
    const body = text.trim();
    stopEdit();
    if (body === m.body) return;
    setError("");
    const show = (x) => setItems((old) => old.map((y) => (y.id === m.id ? x(y) : y)));
    show((y) => ({ ...y, body, edited_at: y.edited_at || new Date().toISOString(), unsure: true }));
    try {
      await putBack(await editMessage(me, m, body));
      onChanged();
    } catch (e) {
      show((y) => (y.unsure ? m : y));
      setError(e.message);
      // Only the connection was in the way: the new words stay in the box, for another try.
      const now = does.current;
      if (!retryable(e) || now.editing || now.replyTo || gone.current.has(m.id)) return;
      setAside.current = now.text;
      setEditing(m);
      setText(body);
    }
  };
  const submit = () => {
    if (!ready) return;
    if (editing) return void saveEdit();
    const draft = text;
    const files = pending.filter(done);
    setText("");
    setPending([]);
    const restore = () => setText((now) => now || draft); // a refused message goes back in the box
    if (!files.length) {
      send({ kind: "text", body: draft }).then((ok) => ok || restore());
      return;
    }
    // They go out one after another, in this order.
    files.forEach(async (p, i) => {
      const last = i === files.length - 1;
      const kind = p.sealed?.kind || (p.media.media_type === "video" ? "video" : "image");
      const ok = await send({ kind, ...(p.sealed ? { file: p.sealed } : { media_id: p.media.id }), body: last ? draft.trim() : "" }, { attachment_url: p.preview });
      if (ok) return; // its preview is let go with the page: it may still be waiting on screen
      setPending((now) => [...now, p]);
      if (last) restore();
    });
  };
  const recorded = useRef(new WeakMap()); // recording → what was made of it, for when sending it failed
  /** Voice messages: encrypted when the chat is, otherwise converted by the server. */
  const sendVoice = async (recording, about) => {
    const sealed = await shouldEncrypt(me, conv.id);
    let msg = recorded.current.get(recording);
    if (!msg || !!msg.file !== sealed) {
      const made = sealed ? { file: await uploadSealed(recording, { voice: about }) } : { media_id: (await upload(recording)).id };
      msg = { kind: "voice", key: msg?.key || newKey(), ...made };
      recorded.current.set(recording, msg);
    }
    // The recorder keeps the recording until it's there, so it doesn't need to wait in the chat.
    const reply = replyTo;
    arrived(await sendMessage(me, conv.id, reply ? { ...msg, reply_to: reply.id } : msg));
    setReplyTo(null);
    onChanged();
  };

  // What's typed stays when you leave the chat, or when the phone closes the app.
  const draftName = `chat:${conv.id}`;
  const drafted = useRef(false);
  useEffect(() => {
    let gone = false;
    draftOf(draftName, me.id).then((kept) => {
      if (gone) return;
      drafted.current = true;
      setText((now) => now || kept || "");
    });
    return () => {
      gone = true;
    };
  }, [draftName, me.id]);
  useEffect(() => {
    if (!editing && (drafted.current || text)) keepDraft(draftName, me.id, text.trim() ? text : null);
  }, [draftName, me.id, text, editing]);

  const onType = (v) => {
    setText(v);
    if (editing || !v) return;
    if (Date.now() - lastTyping.current > 3000) {
      lastTyping.current = Date.now();
      api(`/conversations/${conv.id}/typing`, { method: "POST" }).catch(() => {});
    }
  };

  const react = async (m, emoji) => {
    try {
      const list = await reactTo(me, m, emoji);
      showReactions(m.id, reactionTurn(m.id), list);
    } catch (e) {
      toast(e.message);
    }
  };

  const unsend = async (m) => {
    try {
      await api(`/messages/${m.id}`, { method: "DELETE" });
    } catch (e) {
      return toast(e.message);
    }
    takeAway(m.id);
    const undo = () =>
      api(`/messages/${m.id}/restore`, { method: "POST" })
        .then(bringBack)
        .catch((e) => toast(e.message));
    toast(tr("Message unsent"), { action: tr("Undo"), onAction: undo });
  };

  // What the messages can do, always the same functions, so typing doesn't draw them all again.
  useLayoutEffect(() => {
    does.current = { call, unsend, goTo, react, startEdit, stopEdit, editing, replyTo, text };
  });
  const on = useMemo(
    () => ({
      call: (kind) => does.current.call(kind),
      unsend: (m) => does.current.unsend(m),
      report: setReporting,
      forward: setForwarding,
      edit: (m) => does.current.startEdit(m),
      reply: (m) => {
        if (does.current.editing) does.current.stopEdit();
        setReplyTo(m);
        input.current?.focus();
      },
      jump: (id) => does.current.goTo(id),
      react: (m, emoji) => does.current.react(m, emoji),
      failed: (e) => setError(e.message),
    }),
    []
  );

  // Nothing on screen says a message can be held, so say it once.
  const hasMessages = items.length > 0;
  useEffect(() => {
    if (!hasMessages || localStorage.getItem(HOLD_KNOWN) || !window.matchMedia("(hover: none)").matches) return;
    localStorage.setItem(HOLD_KNOWN, "1");
    toast(tr("Swipe a message to reply, or hold it for more"));
  }, [hasMessages]);

  /** Puts an emoji where the cursor is. */
  const addEmoji = (emoji) => {
    const el = input.current;
    const [from, to] = [el.selectionStart, el.selectionEnd];
    setText((t) => t.slice(0, from) + emoji + t.slice(to));
    el.focus();
    requestAnimationFrame(() => el.setSelectionRange(from + emoji.length, from + emoji.length));
  };
  const near = useMemo(() => (conv.is_group ? conv.members.filter((m) => m.id !== me.id) : []), [conv.is_group, conv.members, me.id]);

  const other = others(conv, me)[0];
  const waiting = useMemo(() => outbox.map((x) => ({ id: x.key, sender: me, created_at: x.at, reactions: [], encrypted: !!keys?.end_to_end, e2ee: "ok", ...x.show, pending: x })), [outbox, me, keys]);
  // "Seen" goes under your latest message, once the others have opened the chat since.
  const lastMine = [...items].reverse().find((m) => m.sender?.id === me.id && !m.deleted);
  const lastMineIsLatest = lastMine && !newer && items.slice(items.indexOf(lastMine) + 1).every((m) => m.kind === "system");
  let receipt = null;
  if (lastMine && lastMineIsLatest) {
    const seers = others(conv, me).filter((m) => m.last_read_at && new Date(m.last_read_at) >= new Date(lastMine.created_at));
    receipt = !seers.length ? tr("Sent") : conv.is_group ? (seers.length === others(conv, me).length ? tr("Seen by everyone") : tr("Seen by {names}", { names: `${seers.map((m) => m.username).slice(0, 3).join(", ")}${seers.length > 3 ? ` +${seers.length - 3}` : ""}` })) : tr("Seen {last_read_at} ago", { last_read_at: timeAgo(seers[0].last_read_at) });
  }

  return (
    <>
      <h1 className="sr-only">{tr("Chat with {name}", { name: chatTitle(conv, me) })}</h1>
      <div className="thread-head">
        <Link to="/messages" className="icon-btn back plain" aria-label={tr("Back")}><Icon name="back" /></Link>
        <button type="button" className="thread-who plain" onClick={() => setInfo(true)} aria-label={tr("Chat details")}>
          <ChatAvatar conv={conv} me={me} size={40} />
          <span className="grow ellipsis">
            <span className="strong row-inline">{chatTitle(conv, me)}{!conv.is_group && other && <HumanBadge user={other} size={13} />}{conv.muted && <Icon name="bellOff" size={13} />}</span>
            <span className={typing ? "tiny thread-sub typing-now" : "muted tiny thread-sub"}>
              {typing ? <>{conv.is_group ? tr("{name} is typing", { name: typing.username }) : tr("typing")} <TypingDots /></> : conv.is_group ? <>{keys?.end_to_end && <Icon name="e2ee" size={11} label={tr("End-to-end encrypted")} />}{tr("{n} people", { n: conv.members.length })}</> : other ? <>{keys?.end_to_end && <Icon name="e2ee" size={11} label={tr("End-to-end encrypted")} />}{`@${other.username}${other.display_name ? ` · ${other.display_name}` : ""}`}</> : ""}
            </span>
          </span>
        </button>
        {other && !liveCall && ["audio", "video"].map((kind) => {
          const label = kind === "video" ? tr("Video call") : tr("Voice call");
          return <button key={kind} type="button" className="icon-btn" onClick={() => call(kind)} disabled={!canCall} aria-label={`${label} ${conv.is_group ? tr("the group") : other.username}`} title={label}><Icon name={kind === "video" ? "videoCam" : "phone"} /></button>;
        })}
        <button className="icon-btn" onClick={() => setInfo(true)} aria-label={tr("Chat details")} title={tr("Details")}><Icon name="info" /></button>
      </div>
      {liveCall && <GroupCallBanner call={liveCall} me={me} canJoin={canCall} onJoin={call} />}
      <div
        className={dragging ? "thread-body dragging" : "thread-body"}
        role="region"
        aria-label={tr("Conversation")}
        tabIndex={0}
        ref={scroller}
        onScroll={onScroll}
        onLoadCapture={() => { const el = scroller.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }}
        onDragOver={(e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
      >
        {(next === null || (next === undefined && items.length === 0)) && <ChatIntro conv={conv} me={me} keys={keys} />}
        {next === undefined && items.length === 0 && !loadError && <ChatSkeleton />}
        {loadError && items.length === 0 && (
          <div className="say-hi" role="alert">
            <p className="muted small">{loadError}</p>
            <button type="button" className="btn small" onClick={latest}>{tr("Try again")}</button>
          </div>
        )}
        {next === null && items.length + waiting.length === 0 && (
          <div className="say-hi">
            <p className="muted small">{tr("No messages yet. Say hello.")}</p>
            <button type="button" className="wave-btn" onClick={() => send({ kind: "sticker", body: "👋" })}><span>👋</span> {tr("Wave")}</button>
          </div>
        )}
        <MessageList
          items={items}
          waiting={waiting}
          chatId={conv.id}
          isGroup={conv.is_group}
          me={me}
          endToEnd={!!keys?.end_to_end}
          receiptFor={receipt ? lastMine.id : null}
          receipt={receipt}
          canCall={!conv.is_group && canCall}
          newFrom={newFrom}
          on={on}
        />
        {typing && (
          <div className="msg pos-single typing-row">
            <Avatar user={typing} size={28} />
            <div className="bubble typing-bubble" role="img" aria-label={tr("{name} is typing", { name: typing.username })}><TypingDots /></div>
          </div>
        )}
      </div>
      {(away || newer || fresh > 0) && (
        <button type="button" className={fresh ? "jump-latest has-new" : "jump-latest"} onClick={toBottom} aria-label={tr("Jump to latest")}>
          <Icon name="down" size={16} />{fresh > 0 && <span>{tr("{fresh} new", { fresh })}</span>}
        </button>
      )}
      {picker === "emoji" && <EmojiPanel onPick={addEmoji} onClose={() => setPicker(null)} />}
      {picker === "media" && (
        <MediaPanel
          onGif={(u) => { setPicker(null); send({ kind: "gif", gif_url: u }, { attachment_url: u }); }}
          onSticker={(st) => { setPicker(null); send({ kind: "sticker", sticker: st }, { attachment_url: st.url }); }}
          onClose={() => setPicker(null)}
        />
      )}
      {keyNotice.length > 0 && (
        <div className="key-notice" role="status">
          <Icon name="fingerprint" size={18} />
          {conv.is_group ? (
            <span className="grow small">{tr("{names} signed in on a new device. If that's unexpected, compare safety numbers in your one-to-one chat.", { names: namesOf(conv, keyNotice) })}</span>
          ) : (
            <span className="grow small">{tr("@{name} signed in on a new device, so your safety number changed. <a>Verify it</a> if you want to be sure it's them.", { name: other?.username, a: (c) => <button type="button" className="linkish" onClick={() => setInfo(true)}>{c}</button> })}</span>
          )}
          <button type="button" className="icon-btn" aria-label={tr("Dismiss")} onClick={() => setKeyNotice([])}><Icon name="close" size={16} /></button>
        </div>
      )}
      {error && <p role="alert" className="error small pad">{error}</p>}
      {replyTo && (
        <div className="reply-banner">
          <Icon name="reply" size={16} />
          <div className="grow ellipsis">
            <div className="tiny strong">{tr("Replying to {name}", { name: replyTo.sender?.id === me.id ? tr("yourself") : replyTo.sender?.username })}</div>
            <div className="tiny muted ellipsis">{describe(replyTo)}</div>
          </div>
          <button type="button" className="icon-btn" aria-label={tr("Cancel reply")} onClick={() => setReplyTo(null)}><Icon name="close" size={16} /></button>
        </div>
      )}
      {editing && (
        <div className="reply-banner">
          <Icon name="pen" size={16} />
          <div className="grow ellipsis">
            <div className="tiny strong">{editing.kind === "text" ? tr("Editing your message") : tr("Editing your caption")}</div>
            <div className="tiny muted ellipsis">{editing.body || describe(editing)}</div>
          </div>
          <button type="button" className="icon-btn" aria-label={tr("Cancel editing")} onClick={stopEdit}><Icon name="close" size={16} /></button>
        </div>
      )}
      {pending.length > 0 && !editing && (
        <div className="pending-tray" role="group" aria-label={tr("Ready to send")}>
          {pending.map((p) => (
            <div key={p.key} className={p.error ? "pending-item failed" : "pending-item"}>
              {p.kind === "video" ? <video src={firstFrame(p.preview)} preload="metadata" muted playsInline /> : <img src={p.preview} alt="" />}
              {!done(p) && !p.error && (
                <div className="pending-progress" title={describeUpload(p.u)}><span style={{ width: `${Math.round(barValue(p.u) * 100)}%` }} /></div>
              )}
              {p.error && (p.canRetry
                ? <button type="button" className="pending-error" title={tr("{error}. Tap to try again", { error: p.error })} aria-label={tr("{error}. Try again", { error: p.error })} onClick={() => startPending(p)}>↻</button>
                : <div className="pending-error" title={p.error}>!</div>)}
              {p.kind === "video" && <span className="pending-kind"><Icon name="play" size={12} /></span>}
              <button type="button" className="pending-x" aria-label={tr("Remove")} onClick={() => dropPending(p.key)}><Icon name="close" size={12} /></button>
            </div>
          ))}
          <button type="button" className="pending-add" onClick={() => fileRef.current.click()} aria-label={tr("Add more")}><Icon name="plus" size={20} /></button>
        </div>
      )}
      <form className={recording ? "thread-composer recording" : "thread-composer"} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {!recording && (
          <>
            <button type="button" className={picker === "emoji" ? "icon-btn on" : "icon-btn"} onClick={() => setPicker(picker === "emoji" ? null : "emoji")} aria-expanded={picker === "emoji"} aria-label={tr("Emoji")} title={tr("Emoji")}><Icon name="smile" /></button>
            {!editing && <button type="button" className={picker === "media" ? "icon-btn on" : "icon-btn"} onClick={() => setPicker(picker === "media" ? null : "media")} aria-expanded={picker === "media"} aria-label={tr("Stickers and GIFs")} title={tr("Stickers and GIFs")}><Icon name="sticker" /></button>}
            {!editing && <button type="button" className="icon-btn" onClick={() => fileRef.current.click()} aria-label={tr("Photos and videos")} title={tr("Photos and videos")}><Icon name="image" /></button>}
            <input ref={fileRef} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
            <MentionBox
              ref={input}
              near={near}
              only
              className="composer-input"
              aria-label={editing ? tr("Edit message") : replyTo ? tr("Reply to {name}", { name: replyTo.sender?.id === me.id ? tr("yourself") : replyTo.sender?.username }) : tr("Message to {conv}", { conv: chatTitle(conv, me) })}
              placeholder={pending.length || (editing && editing.kind !== "text") ? tr("Add a caption…") : replyTo ? tr("Reply…") : tr("Message…")}
              value={text}
              onChange={onType}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !composing(e)) {
                  if (editing) stopEdit();
                  setReplyTo(null);
                }
                // On a phone there's a button to send with, and no other way to start a new line.
                if (isEnter(e) && !e.shiftKey && !touchOnly()) { e.preventDefault(); submit(); }
                if (e.key === "ArrowUp" && !text && !editing && !pending.length && !composing(e)) {
                  const last = items.findLast((m) => m.sender?.id === me.id && !m.deleted && m.kind !== "call");
                  if (last && canEdit(last)) { e.preventDefault(); startEdit(last); }
                }
              }}
              onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length && !editing) { e.preventDefault(); addFiles(files); } }}
              maxLength={4000}
            />
          </>
        )}
        {editing ? (
          <button className="send-round" disabled={!ready} aria-label={tr("Save")}><Icon name="check" size={18} /></button>
        ) : text.trim() || pending.length ? (
          <button className="send-round" disabled={!ready} aria-label={tr("Send")}><Icon name="send" size={18} /></button>
        ) : (
          <VoiceRecorder onActive={setRecording} send={sendVoice} />
        )}
      </form>
      {info && <ChatInfo conv={conv} keys={keys} onClose={() => setInfo(false)} onChanged={onChanged} onPrefs={onPrefs} onMute={onMute} onDelete={onDelete} onLeft={onLeft} onSearch={() => { setInfo(false); setFindIn(true); }} />}
      {findIn && <ChatSearch me={me} conv={conv} title={chatTitle(conv, me)} onClose={() => setFindIn(false)} />}
      {forwarding && <ForwardModal message={forwarding} preview={forwarding.body || describe(forwarding)} onClose={() => setForwarding(null)} />}
      {reporting && <ReportModal who={reporting.sender} targetType="message" targetId={reporting.id} sharedText={reporting.encrypted && reporting.e2ee === "ok" ? reporting.body : undefined} sharedFile={reporting.media ? () => openFile(reporting) : undefined} messageKey={reporting.messageKey} before={leadingTo(items, reporting)} onClose={() => setReporting(null)} />}
    </>
  );
}

/** What encryption doesn't hide, said where people check whether a chat is encrypted. */
function StillVisible({ group }) {
  return (
    <details className="still-visible small">
      <summary>{tr("What our server can still see")}</summary>
      <ul className="muted">
        <li>{tr("Who is in the chat, and when each message is sent, changed and read.")}</li>
        {group && <li>{tr("The group's name.")}</li>}
        <li>{tr("Whether a message is text, a photo, a voice message or a shared post, and how big it is. Not what's in it.")}</li>
        <li>{tr("Which message someone replies or reacts to. Not what they say, or the emoji.")}</li>
        <li>{tr("When you call, and for how long.")}</li>
      </ul>
      <p className="muted">{tr("To show you a shared post, a story someone replied to, a GIF or a sticker, the app has to load it. Whoever stores it can see that, but we don't save it with the chat.")}</p>
    </details>
  );
}

/** The safety number for a one-to-one chat, and a local "verified" mark. */
function Encryption({ conv, keys, me }) {
  const other = others(conv, me)[0];
  const [number, setNumber] = useState(null);
  const [verified, setV] = useState(() => (other ? verifiedNumber(me.id, other.id) : null));
  useEffect(() => {
    if (keys?.end_to_end) safetyNumber(keys).then((g) => setNumber(g.join(" ")));
  }, [keys]);
  if (conv.is_group) {
    return (
      <section>
        <div className="info-label">{tr("Encryption")}</div>
        <E2eeNote conv={conv} keys={keys} />
        {keys?.end_to_end && <StillVisible group />}
        {keys?.end_to_end && <p className="tiny muted">{tr("New people can't read what was sent before they joined, and people who leave can't read what comes after. To check that someone is who they say they are, compare safety numbers in your one-to-one chat with them.")}</p>}
      </section>
    );
  }
  if (!keys) return null;
  if (!keys.end_to_end) {
    return (
      <section>
        <div className="info-label">{tr("Encryption")}</div>
        <p className="e2ee-note"><Icon name="unlocked" size={14} /> {tr("Not end-to-end encrypted yet. It turns on by itself once you've both opened Messages on an up-to-date app.")}</p>
      </section>
    );
  }
  const isVerified = verified && verified === number;
  const toggle = () => {
    const next = isVerified ? null : number;
    setVerified(me.id, other.id, next);
    setV(next);
  };
  const devices = keys.members.find((m) => m.user_id === other.id)?.devices.length || 0;
  return (
    <section>
      <div className="info-label">{tr("Encryption")}</div>
      <p className="e2ee-note on"><Icon name="e2ee" size={14} /> {tr("Messages and calls with @{name} are end-to-end encrypted: only your devices and theirs can open them. That covers photos, videos, voice messages, GIFs, shared posts and reactions.", { name: other.username })}</p>
      <StillVisible />
      <div className="safety">
        <div className="tiny muted">{tr("Safety number")}{devices > 1 ? ` · ${tr("they use {devices} devices", { devices })}` : ""}</div>
        <code className="safety-number">{number || "…"}</code>
        <p className="tiny muted">{tr("Compare this with @{name}, in person or on a call. If it matches on both screens, nobody is listening in between. It changes when either of you adds a device.", { name: other.username })}</p>
        <button type="button" className={isVerified ? "btn small ok" : "btn small"} onClick={toggle} disabled={!number}>
          <Icon name={isVerified ? "ok" : "fingerprint"} size={16} /> {isVerified ? tr("Verified") : tr("Mark as verified")}
        </button>
        {verified && !isVerified && <p className="tiny error">{tr("Your safety number changed since you verified it.")}</p>}
      </div>
    </section>
  );
}

function ChatInfo({ conv, keys, onClose, onChanged, onPrefs, onMute, onDelete, onLeft, onSearch }) {
  const { user: me } = useAuth();
  const [title, setTitle] = useState(conv.title);
  const [add, setAdd] = useState("");
  const [error, setError] = useState("");
  const [media, setMedia] = useState(null);
  const [viewing, setViewing] = useState(null);
  const [asking, setAsking] = useState(null); // "block" or "report", in a one-to-one chat
  const amAdmin = conv.members.find((m) => m.id === me.id)?.role === "admin";
  const other = !conv.is_group && others(conv, me)[0];
  useEffect(() => {
    api(`/conversations/${conv.id}/media`)
      .then(async (r) => {
        await openMessages(me, r.items.map((x) => x.message).filter(Boolean));
        setMedia(r.items);
      })
      .catch(() => setMedia([]));
  }, [conv.id, me]);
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
    <Modal title={tr("Details")} onClose={onClose}>
      <div className="chat-info">
        <div className="chat-info-head">
          <ChatAvatar conv={conv} me={me} size={72} />
          <div className="strong big">{other ? other.display_name || other.username : chatTitle(conv, me)}{other && <HumanBadge user={other} size={14} />}</div>
          <div className="muted small">{other ? `@${other.username}` : tr("{n} people", { n: conv.members.length })}</div>
        </div>
        <div className="chat-info-actions">
          {other && <Link to={`/${other.username}`} className="info-action plain" onClick={onClose}><Icon name="tag" /><span>{tr("Profile")}</span></Link>}
          <button type="button" className="info-action" onClick={onSearch}><Icon name="search" /><span>{tr("Search")}</span></button>
          <button type="button" className={conv.pinned ? "info-action on" : "info-action"} onClick={() => onPrefs(conv, { pinned: !conv.pinned })}><Icon name={conv.pinned ? "pinOff" : "pin"} /><span>{conv.pinned ? tr("Unpin") : tr("Pin")}</span></button>
          <button type="button" className={conv.muted ? "info-action on" : "info-action"} title={conv.muted_until ? tr("Muted until {time}", { time: until(conv.muted_until) }) : undefined} onClick={() => (conv.muted ? onPrefs(conv, { muted: false }) : onMute(conv))}><Icon name={conv.muted ? "bell" : "bellOff"} /><span>{conv.muted ? tr("Unmute") : tr("Mute")}</span></button>
        </div>
        {conv.is_group && (
          <div className="row gap">
            <input value={title} maxLength={60} placeholder={tr("Group name")} onChange={(e) => setTitle(e.target.value)} />
            <button className="btn" disabled={title === conv.title} onClick={() => run(() => api(`/conversations/${conv.id}`, { method: "PATCH", body: { title } }))}>{tr("Rename")}</button>
          </div>
        )}
        <section>
          <div className="info-label">{tr("Shared photos and videos")}{media?.length ? ` · ${media.length}` : ""}</div>
          {media === null ? (
            <div className="shared-grid">{Array.from({ length: 3 }, (_, i) => <span key={i} className="skeleton" />)}</div>
          ) : media.length === 0 ? (
            <p className="muted small">{tr("Photos and videos you send each other will collect here.")}</p>
          ) : (
            <div className="shared-grid">
              {media.map((x) => x.message ? <SealedCell key={x.id} m={x.message} onOpen={setViewing} /> : (
                <button key={x.id} type="button" className="shared-cell" onClick={() => setViewing(x)} aria-label={x.kind === "video" ? tr("Play video") : tr("Open photo")}>
                  {x.kind === "video" ? <video src={firstFrame(x.url)} muted playsInline preload="metadata" /> : <img src={x.url} alt="" loading="lazy" />}
                  {x.kind === "video" && <span className="pending-kind"><Icon name="play" size={12} /></span>}
                </button>
              ))}
            </div>
          )}
        </section>
        {viewing && <Lightbox src={viewing.url} kind={viewing.kind === "video" ? "video" : "image"} onClose={() => setViewing(null)} />}
        <Encryption conv={conv} keys={keys} me={me} />
        <section>
          <div className="info-label">{conv.is_group ? tr("Members · {n}", { n: conv.members.length }) : tr("In this chat")}</div>
          {conv.members.map((m) => (
            <div key={m.id} className="user-row">
              <Link to={`/${m.username}`} className="user-row-link" onClick={onClose}>
                <Avatar user={m} size={36} />
                <div><div className="strong">{m.username}{m.id === me.id && <span className="muted"> {tr("(you)")}</span>}<HumanBadge user={m} size={12} /></div><div className="muted tiny">{m.role === "admin" && conv.is_group ? tr("Admin") : m.display_name}</div></div>
              </Link>
              {conv.is_group && amAdmin && m.id !== me.id && (
                <button className="btn small" onClick={() => run(() => api(`/conversations/${conv.id}/members/${m.username}`, { method: "DELETE" }))}>{tr("Remove")}</button>
              )}
            </div>
          ))}
        </section>
        {conv.is_group && amAdmin && (
          <div className="row gap">
            <input placeholder={tr("Add by username")} value={add} onChange={(e) => setAdd(e.target.value)} />
            <button className="btn" disabled={!add.trim()} onClick={() => run(async () => { await api(`/conversations/${conv.id}/members`, { method: "POST", body: { usernames: [add] } }); setAdd(""); })}>{tr("Add")}</button>
          </div>
        )}
        <button className="btn danger" onClick={() => { onClose(); onDelete(conv); }}>{tr("Delete chat")}</button>
        {conv.is_group && (
          <button className="btn danger" onClick={async () => (await ask(tr("Leave this group?"), { confirm: tr("Leave"), danger: true })) && api(`/conversations/${conv.id}/members/${me.username}`, { method: "DELETE" }).then(() => { onClose(); onLeft(); })}>
            {tr("Leave group")}
          </button>
        )}
        {other && (
          <div className="row gap wrap">
            <button className="btn danger" onClick={() => setAsking("block")}>{tr("Block {name}", { name: other.username })}</button>
            <button className="btn danger" onClick={() => setAsking("report")}>{tr("Report {name}", { name: other.username })}</button>
          </div>
        )}
        {asking === "block" && <BlockModal user={other} onClose={() => setAsking(null)} onBlocked={onClose} />}
        {asking === "report" && <ReportModal who={other} targetType="user" targetId={other.id} onClose={() => setAsking(null)} />}
        {error && <p role="alert" className="error small">{error}</p>}
      </div>
    </Modal>
  );
}
