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
import { ProfileBadges } from "../components/Badges";
import Icon from "../components/Icon";
import { Grid } from "./Explore";
import { ask, tell } from "../components/Dialogs";
import { MeetModal, MetLine, MetList } from "../components/Meet";
import { signedIn } from "../lib/join";
import { SeriesTab } from "../components/Series";
import { tr, trn } from "../lib/tr";
import { GridSkeleton, ProfileSkeleton, RowsSkeleton } from "../components/Skeleton";

// What people come for stays in view; the rest is one tap away under More.
const REPOSTS = ["reposts", tr("Reposts")];
const SERIES = ["series", tr("Series")];
const EXTRA = [SERIES, ["tagged", tr("Tagged")], ["credited", tr("Credited")], ["commented", tr("Commented")]];
const TABS = [["posts", tr("Posts")], ["reels", tr("Shorts")], REPOSTS];
const YOUR_TABS = [["posts", tr("Posts")], ["reels", tr("Shorts")], ["saved", tr("Saved")]];
const YOUR_EXTRA = [["drafts", tr("Drafts")], REPOSTS, ...EXTRA];

const EMPTY = {
  posts: tr("No posts yet."),
  reels: tr("No shorts yet."),
  reposts: tr("No reposts yet."),
  tagged: tr("Posts they're tagged in show up here."),
  credited: tr("Posts that credit them show up here."),
  commented: tr("Posts they've commented on show up here."),
  saved: tr("Tap the bookmark on a post to keep it here. Only you can see this tab."),
};

const YOUR_EMPTY = {
  tagged: tr("Posts you're tagged in show up here."),
  credited: tr("Posts that credit you show up here."),
  commented: tr("Posts you've commented on show up here."),
};

function Drafts() {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api("/me/drafts").then(setList).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  if (error) return <LoadError message={error} onRetry={load} />;
  if (!list) return <GridSkeleton count={6} />;
  if (!list.length) return <div className="empty"><div className="strong">{tr("No drafts")}</div><div className="muted">{tr("Save a post as a draft to finish it later, or pick a time for it to go out by itself.")}</div></div>;
  const scheduled = list.filter((p) => p.publish_at);
  const rest = list.filter((p) => !p.publish_at);
  return (
    <>
      {scheduled.length > 0 && <><h2 className="drafts-head">{tr("Scheduled")}</h2><Grid posts={scheduled} /></>}
      {scheduled.length > 0 && rest.length > 0 && <h2 className="drafts-head">{tr("Drafts")}</h2>}
      <Grid posts={rest} />
    </>
  );
}

const create = () => window.dispatchEvent(new CustomEvent("create-post", { detail: "photo" }));

/** Your own profile before the first post. */
function FirstPost({ me }) {
  const bare = !me.avatar_url || !me.bio;
  return (
    <div className="empty">
      <div className="strong">{tr("Share your first post")}</div>
      <div className="muted">{tr("A photo, a short, a longer video or just a few words. As long as you made it.")}</div>
      <div className="row gap center first-post">
        <button className="btn primary" onClick={create}>{tr("Create a post")}</button>
        {bare && <Link className="btn" to="/settings?s=profile">{me.avatar_url ? tr("Write your bio") : me.bio ? tr("Add a photo") : tr("Add a photo and bio")}</Link>}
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
      {!feed.loading && !feed.error && feed.items.length === 0 && !((tab === "posts" || tab === "reels") && pinned.length) && (me && tab === "posts" ? <FirstPost me={me} /> : <div className="empty">{(me && YOUR_EMPTY[tab]) || EMPTY[tab] || tr("Nothing here yet.")}</div>)}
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
  if (error) return <NotFound title={error.status === 404 ? tr("That account doesn't exist") : error.message} text={tr("Check the spelling, or it may have been renamed or deleted.")} />;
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
    if (!signedIn(tr("follow {name}", { name: p.username }))) return;
    const following = p.follow_status !== "none";
    if (p.follow_status === "accepted" && p.is_private && !(await ask(tr("Unfollow {name}?", { name: p.username }), { body: tr("Their account is private, so you'll have to ask again to see their posts."), confirm: tr("Unfollow"), danger: true }))) return;
    await change(() => api(`/users/${p.username}/follow`, { method: following ? "DELETE" : "POST" }));
  };
  const message = async () => {
    if (!signedIn(tr("message {name}", { name: p.username }))) return;
    try {
      const c = await api("/conversations", { method: "POST", body: { usernames: [p.username] } });
      navigate(`/messages/${c.id}`);
    } catch (e) {
      tell(tr("Couldn't start a chat"), e.message);
    }
  };

  const setBlock = async (on) => {
    if (!(await change(() => api(`/users/${p.username}/block`, { method: on ? "POST" : "DELETE" })))) return;
    setConfirmBlock(false);
    forgetLists();
    toast(on ? tr("Blocked {name}", { name: p.username }) : tr("Unblocked {name}", { name: p.username }));
  };
  const togglePostAlerts = async () => {
    const on = !p.notify_posts;
    if (!(await change(() => api(`/users/${p.username}/post-alerts`, { method: on ? "POST" : "DELETE" })))) return;
    if (!on) toast(tr("You won't be told when {name} posts", { name: p.username }));
    else if (user.notify_off?.includes("post")) toast(tr("New post notifications are turned off in Settings, so nothing will come yet."));
    else toast(tr("You'll be told when {name} posts", { name: p.username }));
  };
  const unvouch = async () => {
    if (await change(() => api(`/users/${p.username}/vouch`, { method: "DELETE" }))) toast(tr("Vouch withdrawn"));
  };
  const setMute = async (on) => {
    if (!(await change(() => api(`/users/${p.username}/mute`, { method: on ? "POST" : "DELETE" })))) return;
    forgetLists();
    toast(on ? tr("Muted {name}. You won't see their posts or stories.", { name: p.username }) : tr("Unmuted {name}", { name: p.username }));
  };

  const followLabel = p.follow_status === "accepted" ? tr("Following") : p.follow_status === "pending" ? tr("Requested") : p.follows_you ? tr("Follow back") : tr("Follow");
  const [main, extra] = p.is_me ? [YOUR_TABS, YOUR_EXTRA] : [TABS, EXTRA];
  const tab = [...main, ...extra].some(([k]) => k === params.get("tab")) ? params.get("tab") : "posts";
  // One picked from More takes its place in the row.
  const picked = extra.find(([k]) => k === tab)?.[1];
  const setTab = (k) => setParams(k === "posts" ? {} : { tab: k }, { replace: true, preventScrollReset: true });

  return (
    <div className="page">
      <header className="profile-head">
        <Avatar user={p} size={150} />
        <div className="profile-info">
          <div className="row gap">
            <h1 className="username"><span className="username-text" title={p.username}>{p.username}</span><HumanBadge user={p} size={20} /></h1>
            {p.is_me ? (
              <div className="profile-actions">
                <Link className="btn" to="/settings">{tr("Edit profile")}</Link>
                <Link className="btn" to="/me/numbers"><Icon name="poll" size={16} /> {tr("Your numbers")}</Link>
                <button className="btn" onClick={() => setMeeting(true)}><Icon name="handshake" size={16} /> {tr("Met someone")}</button>
              </div>
            ) : (
              <>
                <div className="profile-actions">
                {p.blocked ? (
                  <button className="btn primary" onClick={() => setBlock(false)} disabled={busy}>{tr("Unblock")}</button>
                ) : (
                  <>
                    <button className={p.follow_status === "none" ? "btn primary" : "btn"} onClick={toggleFollow} disabled={busy}>{followLabel}</button>
                    {p.follow_status === "accepted" && !p.muted && (
                      <button
                        className={p.notify_posts ? "btn icon-only on" : "btn icon-only"}
                        aria-pressed={p.notify_posts}
                        aria-label={tr("Tell me when {name} posts", { name: p.username })}
                        title={p.notify_posts ? tr("You'll hear about new posts") : tr("Tell me about new posts")}
                        onClick={togglePostAlerts}
                        disabled={busy}
                      >
                        <Icon name="bell" size={18} filled={p.notify_posts} />
                      </button>
                    )}
                    <button className="btn" onClick={message}>{tr("Message")}</button>
                  </>
                )}
                </div>
                {user && <Menu
                  items={[
                    !p.blocked && !p.met_by_me && { label: tr("We met in person…"), onClick: () => setMeeting(true) },
                    p.can_vouch && !p.blocked && (p.vouched_by_me ? { label: tr("Withdraw your vouch"), onClick: unvouch } : { label: tr("Vouch for {name}", { name: p.username }), onClick: () => setVouching(true) }),
                    !p.blocked && { label: p.muted ? tr("Unmute") : tr("Mute"), onClick: () => setMute(!p.muted) },
                    p.blocked ? { label: tr("Unblock"), onClick: () => setBlock(false) } : { label: tr("Block"), danger: true, onClick: () => setConfirmBlock(true) },
                    { label: tr("Report"), danger: true, onClick: () => setReporting(true) },
                    user.role === "admin" && { label: tr("Open in admin"), onClick: () => navigate(`/admin?user=${p.username}`) },
                  ]}
                />}
              </>
            )}
          </div>
          {p.muted && !p.blocked && <span className="pill">{tr("Muted")}</span>}
          <ProfileBadges user={p} isMe={p.is_me} />
          {(p.vouched || p.vouch_count > 0) && (
            <button className="vouch-line btn link" onClick={() => setList("vouches")}>
              <HumanBadge user={{ vouched: true }} size={14} />
              {p.vouched ? tr("Vouched human") : tr("Not vouched yet")} · {p.vouched_by_me ? trn(p.vouch_count, "{n} person vouches, including you", "{n} people vouch, including you") : trn(p.vouch_count, "{n} person vouches", "{n} people vouch")}
            </button>
          )}
          <MetLine p={p} onOpen={() => setList("met")} />
          <div className="row stats">
            <span>{trn(p.posts_count, "<b>{n}</b> post", "<b>{n}</b> posts", { b: (c) => <b>{c}</b> })}</span>
            <button className="btn link" onClick={() => p.can_view && setList("followers")}>{trn(p.followers_count, "<b>{n}</b> follower", "<b>{n}</b> followers", { b: (c) => <b>{c}</b> })}</button>
            <button className="btn link" onClick={() => p.can_view && setList("following")}>{tr("<a>{following_count}</a> following", { following_count: count(p.following_count), a: (c) => <b>{c}</b> })}</button>
          </div>
          <div className="profile-about">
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

      {p.can_view && <Highlights username={p.username} isMe={p.is_me} />}

      {p.can_view ? (
        <>
          <div className="profile-tabs">
            <div className="ptabs" role="tablist" aria-label={tr("Posts by kind")}>
              {main.map(([k, label]) => (
                <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "ptab active" : "ptab"} onClick={() => setTab(k)}>{label}</button>
              ))}
            </div>
            <Menu
              label={picked ? tr("{picked}, more kinds of posts", { picked }) : tr("More kinds of posts")}
              triggerClass={picked ? "ptab ptab-more active" : "ptab ptab-more"}
              trigger={<>{picked || tr("More")} <Icon name="chevronDown" size={14} stroke={2.4} /></>}
              items={extra.map(([k, label]) => k !== tab && { label, onClick: () => setTab(k) })}
            />
          </div>
          {tab === "drafts" ? <Drafts /> : tab === "series" ? <SeriesTab key={p.username} username={p.username} mine={p.is_me} /> : <Tab key={`${p.username}-${tab}`} username={p.username} tab={tab} me={p.is_me ? p : null} />}
        </>
      ) : p.blocked ? (
        <div className="empty">
          <div className="strong">{tr("You blocked {name}", { name: p.username })}</div>
          <div className="muted">{tr("They can't find your profile, see your posts or message you.")}</div>
        </div>
      ) : (
        <div className="empty">
          <div className="strong">{tr("This account is private")}</div>
          <div className="muted">{tr("Follow to see their photos and videos.")}</div>
        </div>
      )}

      {vouching && <VouchModal p={p} onClose={() => setVouching(false)} onDone={() => { setVouching(false); toast(tr("You vouched for {name}", { name: p.username })); load(); }} />}
      {list === "vouches" && <VouchList username={p.username} onClose={() => setList(null)} />}
      {list === "met" && <MetList username={p.username} onClose={() => setList(null)} />}
      {meeting && <MeetModal onClose={() => { setMeeting(false); load(); }} />}
      {list && list !== "vouches" && list !== "met" && <FollowList username={p.username} kind={list} onClose={() => { setList(null); load(); }} isMe={p.is_me} />}
      {confirmBlock && (
        <Modal title={tr("Block {name}?", { name: p.username })} onClose={() => setConfirmBlock(false)}>
          <div className="sheet">
            <Avatar user={p} size={72} />
            <ul className="sheet-points">
              <li>{tr("They won't be able to find your profile, posts or stories.")}</li>
              <li>{tr("You'll stop following each other, and they can't message you.")}</li>
              <li>{tr("They won't be told that you blocked them.")}</li>
            </ul>
            <button className="btn danger-fill wide" onClick={() => setBlock(true)} disabled={busy}>{tr("Block")}</button>
            <button className="btn wide" onClick={() => setConfirmBlock(false)}>{tr("Cancel")}</button>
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
    <Modal title={kind === "followers" ? tr("Followers") : tr("Following")} onClose={onClose}>
      {!users && <RowsSkeleton count={4} avatar={44} />}
      {users?.length === 0 && <p className="muted center">{tr("Nobody yet.")}</p>}
      {users?.map((u) => (
        <UserRow key={u.id} user={u} onClick={onClose}>
          {isMe && <button className="btn small" onClick={() => remove(u)}>{kind === "followers" ? tr("Remove") : tr("Unfollow")}</button>}
        </UserRow>
      ))}
    </Modal>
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
    <Modal title={tr("Vouch for {name}?", { name: p.username })} onClose={onClose}
      footer={<div className="row gap">{error && <span role="alert" className="error small grow">{error}</span>}<span className="grow" /><button className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn primary" disabled={busy} onClick={send}>{tr("Vouch")}</button></div>}>
      <div className="stack">
        <p className="small">{tr("You're saying <a>{name}</a> is a real person you know, and that what they post is their own work. Only vouch for people you'd stand behind.", { name: p.username, a: (c) => <b>{c}</b> })}</p>
        <input aria-label={tr("How do you know them? (optional)")} placeholder={tr("How do you know them? (optional)")} maxLength={140} value={note} onChange={(e) => setNote(e.target.value)} />
        <p className="muted tiny">{tr("Your vouch and note are public on their profile. You can withdraw it any time.")}</p>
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
    <Modal title={tr("Vouched for by")} onClose={onClose}>
      {!list && <RowsSkeleton count={3} avatar={44} />}
      {list?.length === 0 && <p className="muted">{tr("Nobody has vouched yet.")}</p>}
      {list?.map((v) => (
        <div key={v.id} className="voucher">
          <UserRow user={v} onClick={onClose} />
          {v.note && <p className="voucher-note">"{v.note}"</p>}
        </div>
      ))}
    </Modal>
  );
}
