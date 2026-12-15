import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { count, duration, plural, timeAgo } from "../lib/format";
import { useDebounced, usePaged, useOnScreen } from "../lib/hooks";
import { Thumb } from "../components/PostMedia";
import Avatar from "../components/Avatar";
import HumanBadge from "../components/HumanBadge";
import Icon from "../components/Icon";
import { SearchField, SearchResults } from "./Search";
import { signedIn } from "../lib/join";

export const TYPES = [
  ["all", "All"],
  ["videos", "Videos"],
  ["shorts", "Shorts"],
  ["photos", "Photos"],
  ["words", "Words"],
];

export function TypeChips({ value, onChange }) {
  return (
    <div className="type-chips" role="tablist">
      {TYPES.map(([k, label]) => (
        <button key={k} role="tab" aria-selected={value === k} className={value === k ? "chip on" : "chip"} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );
}

/** A square-ish grid of thumbnails (profiles, tags). */
export function Grid({ posts, mosaic, from }) {
  return (
    <div className={mosaic ? "grid mosaic" : "grid"}>
      {posts.map((p, k) => (
        <Link
          key={p.id}
          to={`/p/${p.id}`}
          state={{ from }}
          className={`plain grid-item${mosaic && p.kind === "reel" && k % 5 === 2 ? " tall" : ""}${p.kind === "video" && mosaic ? " wide" : ""}`}
          style={{ animationDelay: `${Math.min(k % 12, 11) * 30}ms` }}
        >
          <Thumb post={p} />
        </Link>
      ))}
    </div>
  );
}

/** YouTube-style card: 16:9 thumbnail, title, channel line. */
export function VideoCard({ p, from }) {
  const m = p.media[0];
  return (
    <Link to={`/p/${p.id}`} state={{ from }} className="video-card plain">
      <div className="video-thumb">
        <img src={m?.thumb_url || m?.url} alt="" loading="lazy" />
        {m?.duration_ms ? <span className="thumb-len">{duration(m.duration_ms)}</span> : null}
      </div>
      <div className="video-meta">
        <Avatar user={p.author} size={34} />
        <div>
          <div className="video-title">{p.title || p.caption.slice(0, 80)}</div>
          <div className="muted small">{p.author.username} <HumanBadge user={p.author} size={11} /></div>
          <div className="muted tiny">{!p.likes_hidden && `${count(p.like_count)} likes · `}{timeAgo(p.created_at)}</div>
        </div>
      </div>
    </Link>
  );
}

/** A tall 9:16 card for shorts. */
export function ShortCard({ p, from }) {
  const m = p.media[0];
  return (
    <Link to={`/p/${p.id}`} state={{ from }} className="short-card plain">
      <img src={m?.thumb_url || m?.url} alt="" loading="lazy" />
      <div className="short-cap">{p.caption.slice(0, 60)}</div>
      {!p.likes_hidden && <div className="short-likes">♥ {count(p.like_count)}</div>}
    </Link>
  );
}

/** A card for a words-only post, like a note on paper. */
export function WordsCard({ p, from }) {
  return (
    <Link to={`/p/${p.id}`} state={{ from }} className="words-card plain">
      <div className="words-author"><Avatar user={p.author} size={24} /> <b>{p.author.username}</b> <HumanBadge user={p.author} size={11} /></div>
      <p>{p.caption.length > 280 ? p.caption.slice(0, 280) + "…" : p.caption}</p>
      <div className="muted tiny">♥ {count(p.like_count)} · {count(p.comment_count)} replies · {timeAgo(p.created_at)}</div>
    </Link>
  );
}

/** Lays out a mixed list: each kind gets the shape that suits it. */
export function MixedGrid({ posts, type, from }) {
  if (type === "videos") return <div className="video-grid">{posts.map((p) => <VideoCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "shorts") return <div className="short-grid">{posts.map((p) => <ShortCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "words") return <div className="words-grid">{posts.map((p) => <WordsCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "photos") return <Grid posts={posts} from={from} />;
  return (
    <div className="mixed-grid">
      {posts.map((p, k) => {
        const style = { animationDelay: `${Math.min(k % 12, 11) * 30}ms` };
        if (p.kind === "video") return <div key={p.id} className="mix wide" style={style}><VideoCard p={p} from={from} /></div>;
        if (p.kind === "reel") return <div key={p.id} className="mix tall" style={style}><ShortCard p={p} from={from} /></div>;
        if (p.kind === "text") return <div key={p.id} className="mix" style={style}><WordsCard p={p} from={from} /></div>;
        return (
          <Link key={p.id} to={`/p/${p.id}`} state={{ from }} className="mix plain grid-item" style={style}>
            <Thumb post={p} />
          </Link>
        );
      })}
    </div>
  );
}

/** Ways into the network by what people make, each a tag page. */
const CRAFTS = [
  ["photography", "Photography", "camera"],
  ["film", "Film", "reels"],
  ["writing", "Writing", "pen"],
  ["handmade", "Handmade", "hammer"],
  ["music", "Music", "music"],
  ["food", "Food", "food"],
  ["landscape", "Outdoors", "mountain"],
  ["art", "Art", "palette"],
];

function Crafts() {
  return (
    <section className="ex-section" aria-label="Browse by craft">
      <div className="crafts">
        {CRAFTS.map(([tag, label, icon], i) => (
          <Link key={tag} to={`/tags/${tag}`} className="craft plain" style={{ animationDelay: `${i * 35}ms` }}>
            <span className="craft-icon"><Icon name={icon} size={20} /></span>
            <span>{label}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** The most-watched long video right now, shown big. */
function Spotlight({ p }) {
  const m = p.media[0];
  return (
    <Link to={`/p/${p.id}`} state={{ from: { type: "explore", kind: "videos" } }} className="spotlight plain">
      <img src={m?.thumb_url || m?.url} alt="" />
      <span className="spot-shade" />
      <span className="spot-tag"><Icon name="play" size={12} /> Spotlight</span>
      <span className="spot-body">
        <span className="spot-title">{p.title || p.caption.slice(0, 80)}</span>
        <span className="spot-by"><Avatar user={p.author} size={22} /> {p.author.username} <HumanBadge user={p.author} size={12} />{m?.duration_ms ? <> · {duration(m.duration_ms)}</> : null}</span>
      </span>
      <span className="spot-play" aria-hidden="true"><Icon name="play" size={26} /></span>
    </Link>
  );
}

function Trending({ tags }) {
  return (
    <section className="trending" aria-label="Trending this week">
      <div className="ex-head"><h2><Icon name="trending" size={18} /> Talked about this week</h2></div>
      <ol>
        {tags.map((t, i) => (
          <li key={t.tag}>
            <Link to={`/tags/${encodeURIComponent(t.tag)}`} className="trend plain">
              <span className="trend-n">{i + 1}</span>
              <span className="grow">
                <span className="strong">#{t.tag}</span>
                <span className="muted tiny">{plural(t.post_count, "post")}</span>
              </span>
              <Icon name="forward" size={16} />
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Shelf({ title, icon, to, children }) {
  const row = useRef(null);
  const nudge = (dir) => row.current?.scrollBy({ left: dir * row.current.clientWidth * 0.8, behavior: "smooth" });
  return (
    <section className="ex-section">
      <div className="ex-head">
        <h2>{icon && <Icon name={icon} size={18} />} {title}</h2>
        <span className="row gap-s">
          {to && <Link to={to} className="small strong plain see-all">See all</Link>}
          <button type="button" className="icon-btn shelf-btn" onClick={() => nudge(-1)} aria-label="Scroll back"><Icon name="back" size={18} /></button>
          <button type="button" className="icon-btn shelf-btn" onClick={() => nudge(1)} aria-label="Scroll on"><Icon name="forward" size={18} /></button>
        </span>
      </div>
      <div className="shelf" ref={row}>{children}</div>
    </section>
  );
}

function PersonCard({ u }) {
  const [status, setStatus] = useState("none");
  const go = async () => {
    if (!signedIn(`follow ${u.username}`)) return;
    const r = await api(`/users/${u.username}/follow`, { method: status === "none" ? "POST" : "DELETE" }).catch(() => null);
    if (r) setStatus(r.follow_status);
  };
  return (
    <div className="person-card">
      <Link to={`/${u.username}`} className="plain person-card-link">
        <Avatar user={u} size={72} />
        <span className="strong ellipsis person-card-name">{u.display_name || u.username}<HumanBadge user={u} size={12} /></span>
        <span className="muted tiny ellipsis">@{u.username}</span>
        <span className="muted tiny person-why">{u.followed_by ? `Followed by ${u.followed_by}${u.mutual_count > 1 ? ` +${u.mutual_count - 1}` : ""}` : "New to you"}</span>
      </Link>
      <button type="button" className={status === "none" ? "btn primary small" : "btn small"} onClick={go}>
        {status === "accepted" ? "Following" : status === "pending" ? "Requested" : "Follow"}
      </button>
    </div>
  );
}

/** The top of Explore on "All": crafts, a spotlight, what's trending, shorts and people. */
function Discover({ onShown }) {
  const [videos, setVideos] = useState(null);
  const [shorts, setShorts] = useState(null);
  const [tags, setTags] = useState(null);
  const [people, setPeople] = useState(null);
  useEffect(() => {
    api("/explore?type=videos").then((r) => setVideos(r.items)).catch(() => setVideos([]));
    api("/explore?type=shorts").then((r) => setShorts(r.items)).catch(() => setShorts([]));
    api("/tags/trending").then(setTags).catch(() => setTags([]));
    api("/me/suggestions").then((r) => setPeople(r.slice(0, 12))).catch(() => setPeople([]));
  }, []);
  const spot = videos?.[0];
  useEffect(() => {
    onShown([spot?.id, ...(shorts || []).slice(0, 12).map((p) => p.id)].filter(Boolean));
  }, [spot, shorts, onShown]);
  return (
    <>
      <Crafts />
      {(spot || tags?.length > 0) && (
        <div className={spot && tags?.length ? "ex-split" : "ex-split one"}>
          {spot && <Spotlight p={spot} />}
          {tags?.length > 0 && <Trending tags={tags.slice(0, 6)} />}
        </div>
      )}
      {shorts?.length > 0 && (
        <Shelf title="Shorts" icon="reels" to="/reels">
          {shorts.slice(0, 12).map((p) => <ShortCard key={p.id} p={p} from={{ type: "explore", kind: "shorts" }} />)}
        </Shelf>
      )}
      {people?.length > 0 && (
        <Shelf title="People to know" icon="users">
          {people.map((u) => <PersonCard key={u.id} u={u} />)}
        </Shelf>
      )}
      <div className="ex-head fresh-head"><h2><Icon name="sparkles" size={18} /> Fresh from people</h2></div>
    </>
  );
}

export default function Explore() {
  const [q, setQ] = useState("");
  const [type, setType] = useState("all");
  const term = useDebounced(q.trim());
  const feed = usePaged(async (offset) => {
    const r = await api(`/explore?offset=${offset || 0}&type=${type}`);
    return { items: r.items, next: r.next_offset };
  }, [type]);
  const sentinel = useOnScreen(() => !term && feed.hasMore && feed.more());
  const from = { type: "explore", kind: type };
  const [shown, setShown] = useState([]);
  // Whatever the shelves above already show stays out of the grid below.
  const posts = type === "all" ? feed.items.filter((p) => !shown.includes(p.id)) : feed.items;
  return (
    <div className="page wide-page explore">
      {!term && (
        <header className="explore-hero">
          <h1>Explore</h1>
          <p className="muted">Made by people, not machines. New work from people you don't follow yet.</p>
        </header>
      )}
      <div className="sticky-search glass">
        <SearchField value={q} onChange={setQ} placeholder="Search videos, posts, people or #tags" />
        {!term && <TypeChips value={type} onChange={setType} />}
      </div>
      {term ? (
        <SearchResults key={term} term={term} />
      ) : (
        <>
          {type === "all" && <Discover onShown={setShown} />}
          <MixedGrid posts={posts} type={type} from={from} />
          {feed.loading && <div className="grid">{Array.from({ length: 6 }, (_, i) => <div key={i} className="thumb skeleton" />)}</div>}
          {!feed.loading && feed.items.length === 0 && <div className="empty"><p className="strong">Nothing here yet</p><p>Posts from public accounts show up here.</p></div>}
          {!feed.loading && !feed.hasMore && feed.items.length > 0 && (
            <div className="ex-end">
              <p className="strong">That's everything for now</p>
              <p className="muted small">New work shows up here as people post it.</p>
            </div>
          )}
        </>
      )}
      <div ref={sentinel} />
    </div>
  );
}
