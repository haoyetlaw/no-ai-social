import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { count } from "../lib/format";
import { usePaged, useOnScreen } from "../lib/hooks";
import Avatar from "../components/Avatar";
import Menu from "../components/Menu";
import Modal from "../components/Modal";
import ReportModal from "../components/ReportModal";
import { Highlights } from "../components/Stories";
import UserRow from "../components/UserRow";
import HumanBadge from "../components/HumanBadge";
import { ProfileBadges, VerifyHumanCard } from "../components/Badges";
import Icon from "../components/Icon";
import { Grid } from "./Explore";
import { tell } from "../components/Dialogs";
import { MeetModal, MetLine, MetList } from "../components/Meet";
import { signedIn } from "../lib/join";
import { GridSkeleton, ProfileSkeleton } from "../components/Skeleton";

const TABS = [
  ["posts", "Posts"],
  ["reels", "Reels"],
  ["reposts", "Reposts"],
  ["tagged", "Tagged"],
  ["credited", "Credited"],
  ["commented", "Commented"],
];

function Drafts() {
  const [list, setList] = useState(null);
  useEffect(() => {
    api("/me/drafts").then(setList).catch(() => setList([]));
  }, []);
  if (!list) return <GridSkeleton count={6} />;
  if (!list.length) return <div className="empty"><div className="strong">No drafts</div><div className="muted">Choose "Save draft" when you create a post to finish it later.</div></div>;
  return <Grid posts={list} />;
}

function Tab({ username, tab }) {
  const [pinned, setPinned] = useState([]);
  useEffect(() => {
    if (tab !== "posts" && tab !== "reels") return;
    api(`/users/${username}/pinned?tab=${tab}`).then(setPinned).catch(() => setPinned([]));
  }, [username, tab]);
  const path = tab === "saved" ? "/me/saved" : `/users/${username}/posts?tab=${tab}`;
  const feed = usePaged(async (cursor) => {
    const sep = path.includes("?") ? "&" : "?";
    const r = await api(`${path}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""}`);
    return { items: r.items.map((i) => i.post), next: r.next_cursor };
  }, [path]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <>
      <Grid posts={tab === "posts" || tab === "reels" ? [...pinned, ...feed.items] : feed.items} from={{ type: "profile", username, tab: tab === "saved" ? "posts" : tab }} />
      {!feed.loading && feed.items.length === 0 && !((tab === "posts" || tab === "reels") && pinned.length) && <div className="empty">Nothing here yet.</div>}
      {feed.loading && <GridSkeleton count={feed.items.length ? 3 : 9} />}
      <div ref={sentinel} />
    </>
  );
}

export default function Profile() {
  const { username } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [p, setP] = useState(null);
  const [error, setError] = useState("");
  const [list, setList] = useState(null);
  const [tab, setTab] = useState("posts");
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [notice, setNotice] = useState("");
  const [vouching, setVouching] = useState(false);
  const [meeting, setMeeting] = useState(false);

  const load = useCallback(() => {
    setError("");
    api(`/users/${username}`).then(setP).catch((e) => setError(e.message));
  }, [username]);
  useEffect(() => {
    setP(null);
    setTab("posts");
    load();
  }, [load]);

  if (error) return <div className="page"><div className="card center"><h3>{error}</h3><Link to="/">Go home</Link></div></div>;
  if (!p) return <div className="page"><ProfileSkeleton /></div>;

  const toggleFollow = async () => {
    if (!signedIn(`follow ${p.username}`)) return;
    setBusy(true);
    try {
      await api(`/users/${p.username}/follow`, { method: p.follow_status === "none" ? "POST" : "DELETE" });
      load();
    } finally {
      setBusy(false);
    }
  };
  const message = async () => {
    if (!signedIn(`message ${p.username}`)) return;
    try {
      const c = await api("/conversations", { method: "POST", body: { usernames: [p.username] } });
      navigate(`/messages/${c.id}`);
    } catch (e) {
      tell("Couldn't start a chat", e.message);
    }
  };

  const flash = (text) => {
    setNotice(text);
    setTimeout(() => setNotice(""), 2200);
  };
  const setBlock = async (on) => {
    setBusy(true);
    try {
      await api(`/users/${p.username}/block`, { method: on ? "POST" : "DELETE" });
      setConfirmBlock(false);
      flash(on ? `Blocked ${p.username}` : `Unblocked ${p.username}`);
      load();
    } finally {
      setBusy(false);
    }
  };
  const unvouch = async () => {
    await api(`/users/${p.username}/vouch`, { method: "DELETE" });
    flash("Vouch withdrawn");
    load();
  };
  const setMute = async (on) => {
    await api(`/users/${p.username}/mute`, { method: on ? "POST" : "DELETE" });
    flash(on ? `Muted ${p.username}. You won't see their posts or stories.` : `Unmuted ${p.username}`);
    load();
  };

  const followLabel = p.follow_status === "accepted" ? "Following" : p.follow_status === "pending" ? "Requested" : p.follows_you ? "Follow back" : "Follow";
  const tabs = p.is_me ? [...TABS, ["saved", "Saved"], ["drafts", "Drafts"]] : TABS;

  return (
    <div className="page">
      <header className="profile-head">
        <Avatar user={p} size={150} />
        <div className="profile-info">
          <div className="row gap">
            <h2 className="username">{p.username}<HumanBadge user={p} size={20} beta={false} /></h2>
            {p.is_me ? (
              <>
                <Link className="btn" to="/settings">Edit profile</Link>
                <button className="btn" onClick={() => setMeeting(true)}><Icon name="handshake" size={16} /> Met someone</button>
              </>
            ) : (
              <>
                {p.blocked ? (
                  <button className="btn primary" onClick={() => setBlock(false)} disabled={busy}>Unblock</button>
                ) : (
                  <>
                    <button className={p.follow_status === "none" ? "btn primary" : "btn"} onClick={toggleFollow} disabled={busy}>{followLabel}</button>
                    <button className="btn" onClick={message}>Message</button>
                  </>
                )}
                {user && <Menu
                  items={[
                    !p.blocked && !p.met_by_me && { label: "We met in person…", onClick: () => setMeeting(true) },
                    p.can_vouch && !p.blocked && (p.vouched_by_me ? { label: "Withdraw your vouch", onClick: unvouch } : { label: `Vouch for ${p.username}`, onClick: () => setVouching(true) }),
                    !p.blocked && { label: p.muted ? "Unmute" : "Mute", onClick: () => setMute(!p.muted) },
                    p.blocked ? { label: "Unblock", onClick: () => setBlock(false) } : { label: "Block", danger: true, onClick: () => setConfirmBlock(true) },
                    { label: "Report", danger: true, onClick: () => setReporting(true) },
                    user.role === "admin" && { label: "Open in admin", onClick: () => navigate(`/admin?user=${p.username}`) },
                  ]}
                />}
              </>
            )}
          </div>
          {p.muted && !p.blocked && <span className="pill">Muted</span>}
          <ProfileBadges user={p} isMe={p.is_me} />
          {(p.vouched || p.vouch_count > 0) && (
            <button className="vouch-line btn link" onClick={() => setList("vouches")}>
              <HumanBadge user={{ vouched: true }} size={14} />
              {p.vouched ? "Vouched human" : "Not vouched yet"} · {p.vouch_count} {p.vouch_count === 1 ? "person vouches" : "people vouch"}{p.vouched_by_me ? ", including you" : ""}
            </button>
          )}
          <MetLine p={p} onOpen={() => setList("met")} />
          <div className="row stats">
            <span><b>{count(p.posts_count)}</b> {p.posts_count === 1 ? "post" : "posts"}</span>
            <button className="btn link" onClick={() => p.can_view && setList("followers")}><b>{count(p.followers_count)}</b> {p.followers_count === 1 ? "follower" : "followers"}</button>
            <button className="btn link" onClick={() => p.can_view && setList("following")}><b>{count(p.following_count)}</b> following</button>
          </div>
          <div>
            {p.display_name && <div className="strong">{p.display_name}{p.pronouns && <span className="pronouns"> {p.pronouns}</span>}</div>}
            {p.bio && <p className="bio">{p.bio}</p>}
            {p.website && (
              <a className="profile-site" href={/^https?:\/\//.test(p.website) ? p.website : `https://${p.website}`} target="_blank" rel="noopener noreferrer nofollow">
                {p.website.replace(/^https?:\/\//, "")}
              </a>
            )}
          </div>
        </div>
      </header>

      {p.is_me && !p.vouched && !p.badges?.includes("human") && <VerifyHumanCard onDone={load} />}
      {p.is_me && !p.vouched && <GetVouched count={p.vouch_count} />}
      {p.can_view && <Highlights username={p.username} isMe={p.is_me} />}

      {p.can_view ? (
        <>
          <div className="profile-tabs">
            {tabs.map(([k, label]) => (
              <button key={k} className={tab === k ? "ptab active" : "ptab"} onClick={() => setTab(k)}>{label}</button>
            ))}
          </div>
          {tab === "drafts" ? <Drafts /> : <Tab key={`${p.username}-${tab}`} username={p.username} tab={tab} />}
        </>
      ) : p.blocked ? (
        <div className="empty">
          <div className="strong">You blocked {p.username}</div>
          <div className="muted">They can't find your profile, see your posts or message you.</div>
        </div>
      ) : (
        <div className="empty">
          <div className="strong">This account is private</div>
          <div className="muted">Follow to see their photos and videos.</div>
        </div>
      )}

      {vouching && <VouchModal p={p} onClose={() => setVouching(false)} onDone={() => { setVouching(false); flash(`You vouched for ${p.username}`); load(); }} />}
      {list === "vouches" && <VouchList username={p.username} onClose={() => setList(null)} />}
      {list === "met" && <MetList username={p.username} onClose={() => setList(null)} />}
      {meeting && <MeetModal onClose={() => { setMeeting(false); load(); }} />}
      {list && list !== "vouches" && list !== "met" && <FollowList username={p.username} kind={list} onClose={() => { setList(null); load(); }} isMe={p.is_me} />}
      {confirmBlock && (
        <Modal title={`Block ${p.username}?`} onClose={() => setConfirmBlock(false)}>
          <div className="sheet">
            <Avatar user={p} size={72} />
            <ul className="sheet-points">
              <li>They won't be able to find your profile, posts or stories.</li>
              <li>You'll stop following each other, and they can't message you.</li>
              <li>They won't be told that you blocked them.</li>
            </ul>
            <button className="btn danger-fill wide" onClick={() => setBlock(true)} disabled={busy}>Block</button>
            <button className="btn wide" onClick={() => setConfirmBlock(false)}>Cancel</button>
          </div>
        </Modal>
      )}
      {notice && <div className="toast" role="status">{notice}</div>}
      {reporting && <ReportModal targetType="user" targetId={p.id} onClose={() => setReporting(false)} />}
    </div>
  );
}

function FollowList({ username, kind, onClose, isMe }) {
  const [users, setUsers] = useState(null);
  const load = useCallback(() => api(`/users/${username}/${kind}`).then(setUsers), [username, kind]);
  useEffect(() => {
    load();
  }, [load]);
  const remove = async (u) => {
    if (kind === "followers") await api(`/users/${u.username}/follower`, { method: "DELETE" });
    else await api(`/users/${u.username}/follow`, { method: "DELETE" });
    load();
  };
  return (
    <Modal title={kind === "followers" ? "Followers" : "Following"} onClose={onClose}>
      {!users && <p className="muted">Loading…</p>}
      {users?.length === 0 && <p className="muted center">Nobody yet.</p>}
      {users?.map((u) => (
        <UserRow key={u.id} user={u} onClick={onClose}>
          {isMe && <button className="btn small" onClick={() => remove(u)}>{kind === "followers" ? "Remove" : "Unfollow"}</button>}
        </UserRow>
      ))}
    </Modal>
  );
}

function GetVouched({ count }) {
  return (
    <div className="get-vouched">
      <Icon name="seal" size={28} />
      <div className="grow">
        <div className="strong">Get your Vouched human badge</div>
        <div className="muted small">
          When 3 vouched members who know you vouch for you, you get the badge, and then you can vouch for others.
          It's how Human stays real without asking for your ID.
        </div>
        <div className="vouch-progress" aria-label={`${Math.min(count, 3)} of 3 vouches`}>
          {[0, 1, 2].map((i) => <span key={i} className={i < count ? "on" : ""} />)}
          <span className="tiny muted">{Math.min(count, 3)} of 3</span>
        </div>
      </div>
    </div>
  );
}

function VouchModal({ p, onClose, onDone }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    setError("");
    try {
      await api(`/users/${p.username}/vouch`, { method: "POST", body: { note } });
      onDone();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Vouch for ${p.username}?`} onClose={onClose}
      footer={<div className="row gap">{error && <span className="error small grow">{error}</span>}<span className="grow" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={send}>Vouch</button></div>}>
      <div className="stack">
        <p className="small">You're saying <b>{p.username}</b> is a real person you know, and that what they post is their own work. Only vouch for people you'd stand behind.</p>
        <input placeholder="How do you know them? (optional)" maxLength={140} value={note} onChange={(e) => setNote(e.target.value)} />
        <p className="muted tiny">Your vouch and note are public on their profile. You can withdraw it any time.</p>
      </div>
    </Modal>
  );
}

function VouchList({ username, onClose }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    api(`/users/${username}/vouches`).then(setList).catch(() => setList([]));
  }, [username]);
  return (
    <Modal title="Vouched for by" onClose={onClose}>
      {!list && <p className="muted">Loading…</p>}
      {list?.length === 0 && <p className="muted">Nobody has vouched yet.</p>}
      {list?.map((v) => (
        <div key={v.id} className="voucher">
          <UserRow user={v} onClick={onClose} />
          {v.note && <p className="voucher-note">"{v.note}"</p>}
        </div>
      ))}
    </Modal>
  );
}
