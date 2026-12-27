import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { count, duration } from "../lib/format";
import Avatar from "./Avatar";
import HumanBadge from "./HumanBadge";
import Icon from "./Icon";
import InviteFriends from "./InviteFriends";
import { toast } from "./PostCard";
import { signedIn } from "../lib/join";

function FollowLink({ u }) {
  const [status, setStatus] = useState("none");
  const go = async () => {
    if (!signedIn(`follow ${u.username}`)) return;
    try {
      const r = await api(`/users/${u.username}/follow`, { method: status === "none" ? "POST" : "DELETE" });
      setStatus(r.follow_status);
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <button aria-label={status === "none" ? `Follow ${u.username}` : `Unfollow ${u.username}`} className={status === "none" ? "rail-follow" : "rail-follow done"} onClick={go}>
      {status === "accepted" ? "Following" : status === "pending" ? "Requested" : "Follow"}
    </button>
  );
}

/** Where the column fits. Narrower screens don't load it at all. Same width as .home-rail in layout.css. */
export const RAIL_FITS = "(min-width: 1181px)";

/**
 * The column beside the home feed on wide screens: you, people to follow, what's being talked
 * about, and long videos. `people={false}` when the feed is already suggesting people.
 */
export default function HomeRail({ people: withPeople = true }) {
  const { user } = useAuth();
  const [people, setPeople] = useState(null);
  const [tags, setTags] = useState(null);
  const [videos, setVideos] = useState(null);
  useEffect(() => {
    api("/tags/trending").then(setTags).catch(() => setTags([]));
    api("/explore?type=videos").then((r) => setVideos(r.items.slice(0, 3))).catch(() => setVideos([]));
  }, []);
  useEffect(() => {
    if (withPeople) api("/me/suggestions").then((r) => setPeople(r.slice(0, 5))).catch(() => setPeople([]));
  }, [withPeople]);
  return (
    <aside className="home-rail" aria-label="More for you">
      {user && (
        <Link to={`/${user.username}`} className="rail-me plain">
          <Avatar user={user} size={48} />
          <span className="grow">
            <b>{user.username}</b>
            <span className="muted small">{user.display_name}</span>
          </span>
          <span className="small rail-link">Profile</span>
        </Link>
      )}
      {user && withPeople && <InviteFriends className="btn small rail-invite" />}

      {withPeople && people?.length > 0 && (
        <section className="rail-card">
          <div className="rail-head"><b>{user ? "Suggested for you" : "Popular on Human"}</b><Link to="/explore" className="small rail-link">See all</Link></div>
          {people.map((u) => (
            <div key={u.id} className="rail-person">
              <Link to={`/${u.username}`} className="rail-person-link plain">
                <Avatar user={u} size={36} />
                <span className="rail-person-text">
                  <span className="strong rail-name"><span className="ellipsis">{u.username}</span><HumanBadge user={u} size={12} /></span>
                  <span className="muted tiny ellipsis">{u.followed_by ? `Followed by ${u.followed_by}` : u.bio || "Popular on Human"}</span>
                </span>
              </Link>
              <FollowLink u={u} />
            </div>
          ))}
        </section>
      )}

      {tags?.length > 0 && (
        <section className="rail-card">
          <div className="rail-head"><b>Talked about this week</b></div>
          <ol className="rail-tags">
            {tags.map((t, i) => (
              <li key={t.tag}>
                <Link to={`/tags/${encodeURIComponent(t.tag)}`} className="plain">
                  <span className="rail-rank">{i + 1}</span>
                  <span className="grow"><b>#{t.tag}</b><span className="muted tiny">{count(t.post_count)} {t.post_count === 1 ? "post" : "posts"}</span></span>
                </Link>
              </li>
            ))}
          </ol>
        </section>
      )}

      {videos?.length > 0 && (
        <section className="rail-card">
          <div className="rail-head"><b>Long videos</b><Link to="/explore?type=videos" className="small rail-link">More</Link></div>
          {videos.map((v) => {
            const m = v.media[0];
            return (
              <Link key={v.id} to={`/p/${v.id}`} state={{ from: { type: "explore", kind: "videos" } }} className="rail-video plain">
                <span className="rail-thumb">
                  {m?.thumb_url ? <img src={m.thumb_url} alt="" loading="lazy" /> : <Icon name="video" />}
                  {m?.duration_ms ? <span className="thumb-len">{duration(m.duration_ms)}</span> : null}
                </span>
                <span className="grow ellipsis">
                  <span className="rail-video-title">{v.title}</span>
                  <span className="muted tiny">{v.author.username}</span>
                </span>
              </Link>
            );
          })}
        </section>
      )}
      <p className="rail-foot tiny muted">Human · Made by people, for people · No AI content</p>
    </aside>
  );
}
