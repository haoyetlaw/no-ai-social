import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { count } from "../lib/format";
import { usePaged, useOnScreen, useScrollMemory } from "../lib/hooks";
import { useTitle } from "../lib/nav";
import { followCache, forgetLists } from "../lib/cache";
import LoadError from "../components/LoadError";
import NotFound from "./NotFound";
import Avatar from "../components/Avatar";
import Menu from "../components/Menu";
import Modal from "../components/Modal";
import { toast } from "../components/PostCard";
import ReportModal from "../components/ReportModal";
import { Highlights } from "../components/Stories";
import UserRow from "../components/UserRow";
import HumanBadge from "../components/HumanBadge";
import { ProfileBadges, VerifyHumanCard } from "../components/Badges";
import Icon from "../components/Icon";
import { Grid } from "./Explore";
import { ask, tell } from "../components/Dialogs";
import { MeetModal, MetLine, MetList } from "../components/Meet";
import { signedIn } from "../lib/join";
import { GridSkeleton, ProfileSkeleton, RowsSkeleton } from "../components/Skeleton";

const TABS = [
  ["posts", "Posts"],
  ["reels", "Shorts"],
  ["reposts", "Reposts"],
  ["tagged", "Tagged"],
  ["credited", "Credited"],
  ["commented", "Commented"],
];

const EMPTY = {
  posts: "No posts yet.",
  reels: "No shorts yet.",
  reposts: "No reposts yet.",
  tagged: "Posts they're tagged in show up here.",
  credited: "Posts that credit them show up here.",
  commented: "Posts they've commented on show up here.",
  saved: "Tap the bookmark on a post to keep it here. Only you can see this tab.",
};

const YOUR_EMPTY = {
  tagged: "Posts you're tagged in show up here.",
  credited: "Posts that credit you show up here.",
  commented: "Posts you've commented on show up here.",
};

function Drafts() {
  const [list, setList] = useState(null);
  useEffect(() => {
    api("/me/drafts").then(setList).catch(() => setList([]));
  }, []);
  if (!list) return <GridSkeleton count={6} />;
  if (!list.length) return <div className="empty"><div className="strong">No drafts</div><div className="muted">Choose "Save draft" when you create a post to finish it later.</div></div>;
  return <Grid posts={list} />;
}

const create = () => window.dispatchEvent(new CustomEvent("create-post", { detail: "photo" }));

/** Your own profile before the first post. */
function FirstPost({ me }) {
  const bare = !me.avatar_url || !me.bio;
  return (
    <div className="empty">
      <div className="strong">Share your first post</div>
      <div className="muted">A photo, a short, a longer video or just a few words. As long as you made it.</div>
      <div className="row gap center first-post">
        <button className="btn primary" onClick={create}>Create a post</button>
        {bare && <Link className="btn" to="/settings?s=profile">{me.avatar_url ? "Write your bio" : me.bio ? "Add a photo" : "Add a photo and bio"}</Link>}
      </div>
    </div>
  );
}

function Tab({ username, tab, me }) {
  // Coming back from a post finds the list where it was; a fresh visit starts at the top.
  const [back] = useState(useNavigationType() === "POP");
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
  }, [path], { keep: `profile:${path}`, restore: back });
  useScrollMemory(`profile:${path}`, feed.items.length > 0, back);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <>
      <Grid posts={tab === "posts" || tab === "reels" ? [...pinned, ...feed.items] : feed.items} from={{ type: "profile", username, tab: tab === "saved" ? "posts" : tab }} />
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && !((tab === "posts" || tab === "reels") && pinned.length) && (me && tab === "posts" ? <FirstPost me={me} /> : <div className="empty">{(me && YOUR_EMPTY[tab]) || EMPTY[tab] || "Nothing here yet."}</div>)}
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
  const [error, setError] = useState(null);
  const [list, setList] = useState(null);
  const [params, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  const [vouching, setVouching] = useState(false);
  const [meeting, setMeeting] = useState(false);

  const load = useCallback(() => {
    setError(null);
    return api(`/users/${username}`).then(setP).catch(setError);
  }, [username]);
  useEffect(() => {
    setP(null);
    setList(null);
    load();
  }, [load]);

  useTitle(p && (p.display_name ? `${p.display_name} (@${p.username})` : `@${p.username}`));

  if (error && (error.status === 0 || error.status >= 500)) return <div className="page"><LoadError message={error.message} onRetry={load} /></div>;
  if (error) return <NotFound title={error.status === 404 ? "That account doesn't exist" : error.message} text="Check the spelling, or it may have been renamed or deleted." />;
  if (!p) return <div className="page"><ProfileSkeleton /></div>;

  /** Runs a change to this relationship and shows the result; says why if it fails. */
  const change = async (fn) => {
    setBusy(true);
    try {
      await fn();
      followCache.delete(p.username);
      await load();
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const toggleFollow = async () => {
    if (!signedIn(`follow ${p.username}`)) return;
    const following = p.follow_status !== "none";
    if (p.follow_status === "accepted" && p.is_private && !(await ask(`Unfollow ${p.username}?`, { body: "Their account is private, so you'll have to ask again to see their posts.", confirm: "Unfollow", danger: true }))) return;
    await change(() => api(`/users/${p.username}/follow`, { method: following ? "DELETE" : "POST" }));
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

  const setBlock = async (on) => {
    if (!(await change(() => api(`/users/${p.username}/block`, { method: on ? "POST" : "DELETE" })))) return;
    setConfirmBlock(false);
    forgetLists();
    toast(on ? `Blocked ${p.username}` : `Unblocked ${p.username}`);
  };
  const togglePostAlerts = async () => {
    const on = !p.notify_posts;
    if (!(await change(() => api(`/users/${p.username}/post-alerts`, { method: on ? "POST" : "DELETE" })))) return;
    if (!on) toast(`You won't be told when ${p.username} posts`);
    else if (user.notify_off?.includes("post")) toast("New post notifications are turned off in Settings, so nothing will come yet.");
    else toast(`You'll be told when ${p.username} posts`);
  };
  const unvouch = async () => {
    if (await change(() => api(`/users/${p.username}/vouch`, { method: "DELETE" }))) toast("Vouch withdrawn");
  };
  const setMute = async (on) => {
    if (!(await change(() => api(`/users/${p.username}/mute`, { method: on ? "POST" : "DELETE" })))) return;
    forgetLists();
    toast(on ? `Muted ${p.username}. You won't see their posts or stories.` : `Unmuted ${p.username}`);
  };

  const followLabel = p.follow_status === "accepted" ? "Following" : p.follow_status === "pending" ? "Requested" : p.follows_you ? "Follow back" : "Follow";
  const tabs = p.is_me ? [...TABS, ["saved", "Saved"], ["drafts", "Drafts"]] : TABS;
  const tab = tabs.some(([k]) => k === params.get("tab")) ? params.get("tab") : "posts";
  const setTab = (k) => setParams(k === "posts" ? {} : { tab: k }, { replace: true, preventScrollReset: true });

  return (
    <div className="page">
      <header className="profile-head">
        <Avatar user={p} size={150} />
        <div className="profile-info">
          <div className="row gap">
            <h1 className="username"><span className="username-text" title={p.username}>{p.username}</span><HumanBadge user={p} size={20} beta={false} /></h1>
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
                    {p.follow_status === "accepted" && !p.muted && (
                      <button
                        className={p.notify_posts ? "btn icon-only on" : "btn icon-only"}
                        aria-pressed={p.notify_posts}
                        aria-label={`Tell me when ${p.username} posts`}
                        title={p.notify_posts ? "You'll hear about new posts" : "Tell me about new posts"}
                        onClick={togglePostAlerts}
                        disabled={busy}
                      >
                        <Icon name="bell" size={18} filled={p.notify_posts} />
                      </button>
                    )}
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
      {/* One step at a time: being vouched for comes after confirming you're human. */}
      {p.is_me && !p.vouched && (p.badges?.includes("human") || p.vouch_count > 0) && <GetVouched count={p.vouch_count} />}
      {p.can_view && <Highlights username={p.username} isMe={p.is_me} />}

      {p.can_view ? (
        <>
          <div className="profile-tabs" role="tablist" aria-label="Posts by kind">
            {tabs.map(([k, label]) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "ptab active" : "ptab"} onClick={() => setTab(k)}>{label}</button>
            ))}
          </div>
          {tab === "drafts" ? <Drafts /> : <Tab key={`${p.username}-${tab}`} username={p.username} tab={tab} me={p.is_me ? p : null} />}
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

      {vouching && <VouchModal p={p} onClose={() => setVouching(false)} onDone={() => { setVouching(false); toast(`You vouched for ${p.username}`); load(); }} />}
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
      {reporting && <ReportModal targetType="user" targetId={p.id} onClose={() => setReporting(false)} />}
    </div>
  );
}

function FollowList({ username, kind, onClose, isMe }) {
  const [users, setUsers] = useState(null);
  const load = useCallback(() => api(`/users/${username}/${kind}`).then(setUsers).catch((e) => { setUsers((u) => u || []); toast(e.message); }), [username, kind]);
  useEffect(() => {
    load();
  }, [load]);
  const remove = async (u) => {
    try {
      if (kind === "followers") await api(`/users/${u.username}/follower`, { method: "DELETE" });
      else await api(`/users/${u.username}/follow`, { method: "DELETE" });
      followCache.delete(u.username);
    } catch (e) {
      toast(e.message);
    }
    load();
  };
  return (
    <Modal title={kind === "followers" ? "Followers" : "Following"} onClose={onClose}>
      {!users && <RowsSkeleton count={4} avatar={44} />}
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
        <input aria-label="How do you know them? (optional)" placeholder="How do you know them? (optional)" maxLength={140} value={note} onChange={(e) => setNote(e.target.value)} />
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
      {!list && <RowsSkeleton count={3} avatar={44} />}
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
