import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { insertAfter } from "../lib/cache";
import { api } from "../lib/api";
import { glide } from "../lib/a11y";
import { useMedia, usePaged, useOnScreen, useScrollMemory } from "../lib/hooks";
import AdCard from "../components/AdCard";
import CreateWindow from "../components/CreateWindow";
import PostCard from "../components/PostCard";
import { StoryTray } from "../components/Stories";
import Suggested from "../components/Suggested";
import { SaferCard } from "../components/Safety";
import InviteFriends from "../components/InviteFriends";
import HomeRail, { RAIL_FITS } from "../components/HomeRail";
import Icon from "../components/Icon";
import { TypeChips } from "./Explore";
import { PromptCard, usePrompt } from "../components/HumanSignals";
import { useAuth } from "../lib/auth";
import LoadError from "../components/LoadError";
import { FeedSkeleton } from "../components/Skeleton";
import { carryOn, keepFeed, lastFeed } from "../lib/lastFeed";
import { lastVisit, sawHome, stillHere } from "../lib/visit";
import { tr, trn } from "../lib/tr";

const FRESH_DAYS = 3;
/** With fewer posts than this, Home leads with people to follow. */
const FEW_POSTS = 4;
/** Coming back sooner than this doesn't ask the server for new posts. */
const AWAY_MS = 60 * 1000;

// Kept outside the page, because you can follow someone, or come back, while Home isn't open.
/** When the feed in memory was loaded (the server's time). */
let loadedAt = null;
let checkedAt = 0;
let followedSince = false;
window.addEventListener("followed", () => (followedSince = true));

/** Where the posts you hadn't seen end. Older ones carry on below. */
function SeenDivider({ nothingNew }) {
  return (
    <div className="older-divider seen-divider">
      <span><Icon name="check" size={14} stroke={2.4} /> {nothingNew ? tr("Nothing new since your last visit") : tr("That's everything new since your last visit")}</span>
    </div>
  );
}

/** The end of the new posts: the feed tells you, instead of scrolling forever. */
function CaughtUp({ count, onOlder }) {
  return (
    <div className="caught-up" role="status">
      <div className="seal"><Icon name="check" size={34} stroke={2.2} /></div>
      <h2>{tr("You're all caught up")}</h2>
      <p className="muted">
        {count > 0 ? trn(count, "That's all {n} post from people you follow in the last {days} days.", "That's all {n} posts from people you follow in the last {days} days.", { days: FRESH_DAYS }) : tr("Nothing new from the last {days} days.", { days: FRESH_DAYS })}{" "}
        {tr("No algorithm, nothing hidden, nothing extra.")}
      </p>
      <span className="hand">{tr("now go outside for a bit")}</span>
      {onOlder && <div><button className="btn small" onClick={onOlder}>{tr("Show older posts")}</button></div>}
    </div>
  );
}

export default function Home() {
  const { user } = useAuth();
  return user ? <MemberHome /> : <GuestHome />;
}

/** Home for logged-out visitors: the newest posts from public accounts, read-only. */
function GuestHome() {
  const [type, setType] = useState("all");
  const wide = useMedia(RAIL_FITS);
  const feed = usePaged(async (cursor) => {
    const r = await api(`/feed?type=${type}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    return { items: r.items, next: r.next_cursor };
  }, [type]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <div className="home-layout">
    <div className="page feed-page">
      <h1 className="sr-only">{tr("Home")}</h1>
      <section className="card guest-welcome">
        <h2>{tr("Everything here was made by a person.")}</h2>
        <p className="muted">{tr("You're looking at the newest posts from public accounts. Join to follow people, like, comment and share your own work.")}</p>
        <div className="row gap">
          <Link className="btn primary" to="/signup">{tr("Create an account")}</Link>
          <Link className="btn" to="/login">{tr("Log in")}</Link>
          <Link className="btn link" to="/explore">{tr("Explore")}</Link>
        </div>
      </section>
      <TypeChips value={type} onChange={setType} />
      {feed.items.map((it) => it.type === "post" && <PostCard key={it.post.id} post={it.post} />)}
      {feed.loading && <FeedSkeleton count={feed.items.length ? 1 : 3} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && (
        <div className="card center stack">
          <h2>{tr("Nothing here yet")}</h2>
          <p className="muted">{tr("There are no public posts of this kind yet.")}</p>
        </div>
      )}
      {!feed.loading && !feed.hasMore && feed.items.length > 0 && <p className="muted center small">{tr("That's everything public for now.")}</p>}
      <div ref={sentinel} />
    </div>
    {wide && <HomeRail />}
    </div>
  );
}

function MemberHome() {
  const { user } = useAuth();
  const wide = useMedia(RAIL_FITS);
  const [creating, setCreating] = useState(null);
  const prompt = usePrompt();
  const [waiting, setWaiting] = useState(""); // what the "new posts" button offers, if anything
  const [seenTo, setSeenTo] = useState(() => lastVisit(user));
  const [answering, setAnswering] = useState(null);
  const [older, setOlder] = useState(false);
  const [type, setType] = useState(() => sessionStorage.getItem("home:type") || "all");
  const [cutoff] = useState(() => Date.now() - FRESH_DAYS * 86400000);
  // The last visit's posts, to look at until the new ones are here.
  const [early] = useState(() => (type === "all" ? lastFeed(user) : null));
  const settle = (shown, list, more) => {
    if (window.scrollY < 300) return null;
    // Already reading: nothing moves. What's new waits behind the button.
    const on = carryOn(shown, list, more);
    if (!on || on.fresh) setWaiting(tr("Show new posts"));
    return on?.items;
  };
  const feed = usePaged(async (cursor) => {
    const r = await api(`/feed?type=${type}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!cursor) {
      if (type === "all") keepFeed(user, r.items);
      loadedAt = r.as_of;
      checkedAt = Date.now();
      followedSince = false;
      setWaiting("");
      if (type === "all") {
        setSeenTo(lastVisit(user));
        sawHome(user, r.as_of);
      }
    }
    return { items: r.items, next: r.next_cursor };
  }, [type], { keep: `home:${type}`, early, settle });
  useScrollMemory(`home:${type}`, feed.items.length > 0);
  // Tapping Home while already at the top of Home checks for new posts.
  const { reload } = feed;
  useEffect(() => {
    window.addEventListener("home-again", reload);
    return () => window.removeEventListener("home-again", reload);
  });
  // Decided once per visit, so the suggestions don't jump away while you're following people from them.
  const [few, setFew] = useState(null);
  if (few === null && !feed.loading && !feed.error) setFew(feed.items.filter((i) => i.type === "post").length < FEW_POSTS);

  // Following someone adds their posts. A nearly empty feed fills up by itself; a full one asks
  // first, so nothing moves under your thumb.
  const latest = useRef(null);
  const [restored] = useState(feed.items.length > 0);
  latest.current = { reload, few };
  useEffect(() => {
    let soon;
    const added = () => {
      clearTimeout(soon);
      soon = setTimeout(() => {
        followedSince = false;
        if (latest.current.few) latest.current.reload();
        else setWaiting(tr("Show posts from who you followed"));
      }, 600);
    };
    if (followedSince && restored) added();
    window.addEventListener("followed", added);
    return () => {
      clearTimeout(soon);
      window.removeEventListener("followed", added);
    };
  }, [restored]);

  // Back after a while, in this tab or from another page: offer what arrived since.
  const check = useCallback(() => {
    if (document.visibilityState !== "visible" || !loadedAt || Date.now() - checkedAt < AWAY_MS) return;
    checkedAt = Date.now();
    api(`/feed/new?type=${type}&since=${encodeURIComponent(loadedAt)}`)
      .then((r) => r.count > 0 && setWaiting(trn(r.count, "{n} new post", "{n} new posts", { n: r.count >= 50 ? "50+" : r.count })))
      .catch(() => {});
  }, [type]);
  useEffect(() => {
    check();
    const change = () => {
      if (document.visibilityState === "hidden") stillHere(user);
      else check();
    };
    document.addEventListener("visibilitychange", change);
    return () => {
      stillHere(user);
      document.removeEventListener("visibilitychange", change);
    };
  }, [check, user]);
  const showWaiting = () => {
    setWaiting("");
    setOlder(false);
    window.scrollTo({ top: 0, behavior: glide() });
    reload();
  };

  const boundary = feed.items.findIndex((i) => i.type === "post" && new Date(i.post.created_at).getTime() < cutoff);
  const paused = !older && boundary >= 0;
  const shown = paused ? feed.items.slice(0, boundary) : feed.items;
  // The first post you had already been given last time. Reposts can be of old posts, so they don't count.
  const seen = seenTo && type === "all" ? shown.findIndex((i) => i.type === "post" && !i.post.reposted_by && new Date(i.post.created_at) <= new Date(seenTo)) : -1;
  const freshCount = shown.filter((i) => i.type === "post" && new Date(i.post.created_at).getTime() >= cutoff).length;
  const sentinel = useOnScreen(() => !paused && feed.hasMore && feed.more());
  const remove = (id) => {
    const at = feed.items.findIndex((i) => i.type === "post" && i.post.id === id);
    const [item, before] = [feed.items[at], feed.items[at - 1]];
    feed.setItems((items) => items.filter((i) => i.type !== "post" || i.post.id !== id));
    return () => feed.setItems((items) => insertAfter(items, item, before));
  };

  return (
    <div className="home-layout">
    <div className="page feed-page">
      <h1 className="sr-only">{tr("Home")}</h1>
      {waiting && <button className="btn primary new-posts" onClick={showWaiting}><Icon name="refresh" size={16} /> {waiting}</button>}
      <StoryTray onCreate={() => setCreating("story")} />
      <SaferCard />
      <PromptCard prompt={prompt} onAnswer={setAnswering} />
      <TypeChips value={type} onChange={(t) => { setType(t); setOlder(false); sessionStorage.setItem("home:type", t); }} />
      {feed.old && feed.error && <LoadError message={tr("This is from your last visit. {error}", { error: feed.error })} onRetry={feed.retry} />}
      {few && <Suggested title={tr("People to follow")} />}
      {few && user && (
        <div className="card invite-card">
          <span className="grow"><b>{tr("Know someone who'd like it here?")}</b> <span className="muted">{tr("Send them your link and you'll follow each other when they join.")}</span></span>
          <InviteFriends />
        </div>
      )}
      {shown.map((it, k) => (
        <Fragment key={it.type === "ad" ? `ad-${k}-${it.ad.id}` : `${it.post.id}-${it.post.reposted_by?.id || ""}`}>
          {older && k === boundary && boundary > 0 && <div className="older-divider">{tr("Older than {days} days", { days: FRESH_DAYS })}</div>}
          {k === seen && <SeenDivider nothingNew={k === 0} />}
          {it.type === "ad" ? <AdCard ad={it.ad} /> : <PostCard post={it.post} onDeleted={remove} />}
          {k === 3 && few === false && !wide && <Suggested />}
        </Fragment>
      ))}
      {paused && !feed.old && <CaughtUp count={freshCount} onOlder={() => setOlder(true)} />}
      {feed.loading && (!paused || feed.old) && <FeedSkeleton count={feed.items.length ? 1 : 3} />}
      {feed.error && !feed.old && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && (
        <div className="card center stack">
          <h2>{tr("Your feed is empty")}</h2>
          <p className="muted">{tr("Follow people to see their posts here, or share something of your own.")}</p>
          <div className="row gap center">
            <Link className="btn primary" to="/explore">{tr("Explore")}</Link>
            <button className="btn" onClick={() => setCreating("photo")}>{tr("Create a post")}</button>
          </div>
        </div>
      )}
      {!paused && !feed.loading && !feed.hasMore && feed.items.length > 0 && (older ? <p className="muted center small">{tr("That's everything. You've reached the very first post.")}</p> : <CaughtUp count={freshCount} />)}
      <div ref={sentinel} />
      {creating && <CreateWindow initialType={creating} onClose={() => setCreating(null)} />}
      {answering && <CreateWindow initialType={answering} prompt={prompt} onClose={() => setAnswering(null)} />}
    </div>
    {wide && <HomeRail people={few === false} />}
    </div>
  );
}
