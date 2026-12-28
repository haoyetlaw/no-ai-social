import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { glide } from "../lib/a11y";
import { count, duration, timeAgo, describePost } from "../lib/format";
import { useDebounced, usePaged, useOnScreen, useScrollMemory } from "../lib/hooks";
import { Thumb } from "../components/PostMedia";
import Avatar from "../components/Avatar";
import HumanBadge from "../components/HumanBadge";
import Icon from "../components/Icon";
import { SearchField, SearchResults } from "./Search";
import { signedIn } from "../lib/join";
import { tr, trn } from "../lib/tr";
import LoadError from "../components/LoadError";
import SortPick from "../components/SortPick";
import { toast } from "../components/PostCard";
import { TileSkeleton } from "../components/Skeleton";

export const TYPES = [
  ["all", tr("All")],
  ["videos", tr("Videos")],
  ["shorts", tr("Shorts")],
  ["photos", tr("Photos")],
  ["words", tr("Words")],
];

/**
 * The four formats people make, each with its own look across Explore and
 * Search: videos sit in a dark screening room, shorts stand tall like a
 * phone, photos are framed like prints, and words are set on ruled paper.
 */
export const FORMATS = {
  videos: { label: tr("Videos"), icon: "video", kind: "video", note: tr("Longer films and how-tos, start to finish") },
  shorts: { label: tr("Shorts"), icon: "reels", kind: "reel", note: tr("Under a minute, filmed upright") },
  photos: { label: tr("Photos"), icon: "camera", kind: "photo", note: tr("Pictures people took themselves") },
  words: { label: tr("Words"), icon: "pen", kind: "text", note: tr("Thoughts and stories, written by hand") },
};
export const formatOf = (p) => (p.kind === "video" ? "videos" : p.kind === "reel" ? "shorts" : p.kind === "text" ? "words" : "photos");

export function TypeChips({ value, onChange }) {
  return (
    <div className="type-chips" role="tablist" aria-label={tr("Kind of post")}>
      {TYPES.map(([k, label]) => (
        <button key={k} role="tab" aria-selected={value === k} className={value === k ? "chip on" : "chip"} onClick={() => onChange(k)}>
          {FORMATS[k] && <Icon name={FORMATS[k].icon} size={15} stroke={2} />}
          {label}
        </button>
      ))}
    </div>
  );
}

/** A small label naming a post's format, so a tile never leaves you guessing. */
export function FormatBadge({ fmt, extra }) {
  const f = FORMATS[fmt];
  return (
    <span className={`fmt-badge fmt-badge-${fmt}`}>
      <Icon name={f.icon} size={12} stroke={2.2} /> {f.label.replace(/s$/, "")}
      {extra && <span className="fmt-badge-extra">{extra}</span>}
    </span>
  );
}

/** A section heading that says which format it holds and leads to all of it. */
export function FormatHead({ fmt, title, onAll, allLabel }) {
  const f = FORMATS[fmt];
  return (
    <div className="ex-head fmt-head">
      <div className="fmt-head-text">
        <span className="fmt-kicker"><Icon name={f.icon} size={14} stroke={2.2} /> {f.label}</span>
        <h2>{title}</h2>
        <span className="fmt-note">{f.note}</span>
      </div>
      {onAll && (
        <button type="button" className="see-all-btn" onClick={onAll}>
          {allLabel || tr("All {label}", { label: f.label.toLowerCase() })} <Icon name="forward" size={16} />
        </button>
      )}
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
          aria-label={describePost(p)}
          className={`plain grid-item${mosaic && p.kind === "reel" && k % 5 === 2 ? " tall" : ""}${p.kind === "video" && mosaic ? " wide" : ""}`}
          style={{ animationDelay: `${Math.min(k % 12, 11) * 30}ms` }}
        >
          <Thumb post={p} />
        </Link>
      ))}
    </div>
  );
}

/** A compact video row: thumbnail on the left, title and channel on the right. */
export function VideoRow({ p, from }) {
  const m = p.media[0];
  return (
    <Link to={`/p/${p.id}`} state={{ from }} className="video-row plain">
      <span className="video-row-thumb">
        <img src={m?.thumb_url || m?.url} alt="" loading="lazy" />
        <span className="video-row-play" aria-hidden="true"><Icon name="play" size={14} /></span>
        {m?.duration_ms ? <span className="thumb-len">{duration(m.duration_ms)}</span> : null}
      </span>
      <span className="video-row-meta">
        <span className="video-row-title">{p.title || p.caption.slice(0, 80)}</span>
        <span className="video-row-by">{p.author.username} <HumanBadge user={p.author} size={11} /></span>
        <span className="video-row-stats">{!p.likes_hidden && `${trn(p.like_count, "{n} like", "{n} likes")} · `}{timeAgo(p.created_at)}</span>
      </span>
    </Link>
  );
}

/** A photo set in a white mat, like a print pinned to the wall. */
export function PhotoTile({ p, from, big }) {
  return (
    <Link to={`/p/${p.id}`} state={{ from }} aria-label={describePost(p)} className={`photo-tile plain${big ? " big" : ""}`}>
      <Thumb post={p} />
      <span className="photo-by"><Avatar user={p.author} size={18} /> {p.author.username}</span>
    </Link>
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
          <div className="muted tiny">{!p.likes_hidden && `${trn(p.like_count, "{n} like", "{n} likes")} · `}{timeAgo(p.created_at)}</div>
        </div>
      </div>
    </Link>
  );
}

/** A tall 9:16 card for shorts. */
export function ShortCard({ p, from }) {
  const m = p.media[0];
  return (
    <Link to={`/p/${p.id}`} state={{ from }} aria-label={describePost(p)} className="short-card plain">
      <img src={m?.thumb_url || m?.url} alt="" loading="lazy" />
      <span className="short-mark" aria-hidden="true"><Icon name="reels" size={14} stroke={2.2} />{m?.duration_ms ? ` ${duration(m.duration_ms)}` : ""}</span>
      <div className="short-cap">{p.caption.slice(0, 60)}</div>
      {!p.likes_hidden && <div className="short-likes">♥ {count(p.like_count)}</div>}
    </Link>
  );
}

/** A card for a words-only post, like a note on paper. */
export function WordsCard({ p, from }) {
  return (
    <Link to={`/p/${p.id}`} state={{ from }} className="words-card plain">
      <span className="words-mark" aria-hidden="true">“</span>
      <div className="words-author"><Avatar user={p.author} size={24} /> <b>{p.author.username}</b> <HumanBadge user={p.author} size={11} /></div>
      <p>{p.caption.length > 280 ? p.caption.slice(0, 280) + "…" : p.caption}</p>
      <div className="muted tiny">{!p.likes_hidden && <>♥ {count(p.like_count)} · </>}{trn(p.comment_count, "{n} reply", "{n} replies")} · {timeAgo(p.created_at)}</div>
    </Link>
  );
}

/** Lays out a mixed list: each kind gets the shape that suits it. */
export function MixedGrid({ posts, type, from }) {
  if (type === "videos") return <div className="video-grid">{posts.map((p) => <VideoCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "shorts") return <div className="short-grid">{posts.map((p) => <ShortCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "words") return <div className="words-grid">{posts.map((p) => <WordsCard key={p.id} p={p} from={from} />)}</div>;
  if (type === "photos") return <div className="photo-wall">{posts.map((p) => <PhotoTile key={p.id} p={p} from={from} />)}</div>;
  return (
    <div className="mixed-grid">
      {posts.map((p, k) => {
        const style = { animationDelay: `${Math.min(k % 12, 11) * 30}ms` };
        const fmt = formatOf(p);
        const shape = fmt === "videos" ? " wide" : fmt === "shorts" ? " tall" : "";
        return (
          <div key={p.id} className={`mix mix-${fmt}${shape}`} style={style}>
            {fmt === "videos" ? <VideoCard p={p} from={from} /> : fmt === "shorts" ? <ShortCard p={p} from={from} /> : fmt === "words" ? <WordsCard p={p} from={from} /> : <PhotoTile p={p} from={from} />}
            <FormatBadge fmt={fmt} />
          </div>
        );
      })}
    </div>
  );
}

/** Ways into the network by what people make, each a tag page. */
const CRAFTS = [
  ["photography", tr("Photography"), "camera"],
  ["film", tr("Film"), "reels"],
  ["writing", tr("Writing"), "pen"],
  ["handmade", tr("Handmade"), "hammer"],
  ["music", tr("Music"), "music"],
  ["food", tr("Food"), "food"],
  ["landscape", tr("Outdoors"), "mountain"],
  ["art", tr("Art"), "palette"],
];

function Crafts() {
  return (
    <section className="ex-section" aria-label={tr("Browse by craft")}>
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
      <span className="spot-tag"><Icon name="play" size={12} /> {tr("Spotlight")}</span>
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
    <section className="trending" aria-label={tr("Trending this week")}>
      <div className="ex-head"><h2><Icon name="trending" size={18} /> {tr("Talked about this week")}</h2></div>
      <ol>
        {tags.map((t, i) => (
          <li key={t.tag}>
            <Link to={`/tags/${encodeURIComponent(t.tag)}`} className="trend plain">
              <span className="trend-n">{i + 1}</span>
              <span className="grow">
                <span className="strong">#{t.tag}</span>
                <span className="muted tiny">{trn(t.post_count, "{n} post", "{n} posts")}</span>
              </span>
              <Icon name="forward" size={16} />
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A row that scrolls sideways, with arrows on wide screens. */
export function Shelf({ children, className = "" }) {
  const row = useRef(null);
  const nudge = (dir) => row.current?.scrollBy({ left: dir * row.current.clientWidth * 0.8, behavior: glide() });
  return (
    <div className="shelf-wrap">
      <div className={`shelf ${className}`} ref={row}>{children}</div>
      <button type="button" className="icon-btn shelf-btn prev" onClick={() => nudge(-1)} aria-label={tr("Scroll back")}><Icon name="back" size={18} /></button>
      <button type="button" className="icon-btn shelf-btn next" onClick={() => nudge(1)} aria-label={tr("Scroll on")}><Icon name="forward" size={18} /></button>
    </div>
  );
}

function PersonCard({ u }) {
  const [status, setStatus] = useState("none");
  const go = async () => {
    if (!signedIn(tr("follow {name}", { name: u.username }))) return;
    try {
      const r = await api(`/users/${u.username}/follow`, { method: status === "none" ? "POST" : "DELETE" });
      setStatus(r.follow_status);
    } catch (e) {
      toast(e.message);
    }
  };
  return (
    <div className="person-card">
      <Link to={`/${u.username}`} className="plain person-card-link">
        <Avatar user={u} size={72} />
        <span className="strong ellipsis person-card-name">{u.display_name || u.username}<HumanBadge user={u} size={12} /></span>
        <span className="muted tiny ellipsis">@{u.username}</span>
        <span className="muted tiny person-why">{u.followed_by ? `${tr("Followed by {name}", { name: u.followed_by })}${u.mutual_count > 1 ? ` +${u.mutual_count - 1}` : ""}` : tr("New to you")}</span>
      </Link>
      <button type="button" className={status === "none" ? "btn primary small" : "btn small"} onClick={go}>
        {status === "accepted" ? tr("Following") : status === "pending" ? tr("Requested") : tr("Follow")}
      </button>
    </div>
  );
}

/** Videos: a dark screening room with one big film and what to watch next. */
function WatchRoom({ videos, onAll }) {
  const [spot, ...rest] = videos;
  const from = { type: "explore", kind: "videos" };
  return (
    <section className="ex-section fmt-room room-videos">
      <FormatHead fmt="videos" title={tr("Now showing")} onAll={onAll} />
      <div className={rest.length ? "watch-room" : "watch-room one"}>
        <Spotlight p={spot} />
        {rest.length > 0 && (
          <div className="watch-next">
            <span className="watch-next-label">{tr("Up next")}</span>
            {rest.slice(0, 3).map((p) => <VideoRow key={p.id} p={p} from={from} />)}
          </div>
        )}
      </div>
    </section>
  );
}

/** Shorts: a row of upright phone-shaped cards. */
function ShortsRow({ shorts, onAll }) {
  return (
    <section className="ex-section fmt-room room-shorts">
      <FormatHead fmt="shorts" title={tr("Quick watches")} onAll={onAll} />
      <Shelf className="shorts-shelf">
        {shorts.map((p) => <ShortCard key={p.id} p={p} from={{ type: "explore", kind: "shorts" }} />)}
      </Shelf>
    </section>
  );
}

/** Photos: a gallery wall of framed prints, one hung large. */
function Gallery({ photos, onAll }) {
  return (
    <section className="ex-section fmt-room room-photos">
      <FormatHead fmt="photos" title={tr("On the wall")} onAll={onAll} />
      <div className="gallery">
        {photos.map((p, i) => <PhotoTile key={p.id} p={p} big={i === 0} from={{ type: "explore", kind: "photos" }} />)}
      </div>
    </section>
  );
}

/** Words: a reading room of ruled notes, beside what people are talking about. */
function ReadingRoom({ words, tags, onAll }) {
  return (
    <section className={tags?.length ? "ex-section fmt-room room-words with-side" : "ex-section fmt-room room-words"}>
      <div className="reading">
        <FormatHead fmt="words" title={tr("Worth reading")} onAll={onAll} />
        <div className="reading-grid">
          {words.map((p) => <WordsCard key={p.id} p={p} from={{ type: "explore", kind: "words" }} />)}
        </div>
      </div>
      {tags?.length > 0 && <Trending tags={tags.slice(0, 6)} />}
    </section>
  );
}

/**
 * The top of Explore on "All": one room per format, each with its own look,
 * then people to know. Reports what it shows so the grid below skips it.
 */
function Discover({ onShown, onType }) {
  const [data, setData] = useState({});
  useEffect(() => {
    const put = (k) => (v) => setData((d) => ({ ...d, [k]: v }));
    for (const t of ["videos", "shorts", "photos", "words"]) {
      api(`/explore?type=${t}`).then((r) => put(t)(r.items)).catch(() => put(t)([]));
    }
    api("/tags/trending").then(put("tags")).catch(() => put("tags")([]));
    api("/me/suggestions").then((r) => put("people")(r.slice(0, 12))).catch(() => put("people")([]));
  }, []);
  const videos = data.videos?.slice(0, 4) || [];
  const shorts = data.shorts?.slice(0, 12) || [];
  const photos = data.photos?.slice(0, 5) || [];
  const words = data.words?.slice(0, 4) || [];
  useEffect(() => {
    onShown([...videos, ...shorts, ...photos, ...words].map((p) => p.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, onShown]);
  const loading = data.videos === undefined && data.photos === undefined;
  return (
    <>
      <Crafts />
      {loading && <div className="room-skeleton skeleton" />}
      {videos.length > 0 && <WatchRoom videos={videos} onAll={() => onType("videos")} />}
      {shorts.length > 0 && <ShortsRow shorts={shorts} onAll={() => onType("shorts")} />}
      {photos.length > 0 && <Gallery photos={photos} onAll={() => onType("photos")} />}
      {(words.length > 0 || data.tags?.length > 0) && (
        words.length > 0 ? <ReadingRoom words={words} tags={data.tags} onAll={() => onType("words")} /> : <div className="ex-section"><Trending tags={data.tags.slice(0, 6)} /></div>
      )}
      {data.people?.length > 0 && (
        <section className="ex-section">
          <div className="ex-head"><h2><Icon name="users" size={18} /> {tr("People to know")}</h2></div>
          <Shelf>{data.people.map((u) => <PersonCard key={u.id} u={u} />)}</Shelf>
        </section>
      )}
    </>
  );
}

/** The heading over a single format on Explore, so each tab feels like its own place. */
function FormatBanner({ fmt }) {
  const f = FORMATS[fmt];
  return (
    <div className={`fmt-banner fmt-banner-${fmt}`}>
      <span className="fmt-banner-icon"><Icon name={f.icon} size={22} stroke={2} /></span>
      <div>
        <h2>{f.label}</h2>
        <p>{f.note}</p>
      </div>
    </div>
  );
}

const ORDERS = [["popular", tr("Popular")], ["new", tr("Newest")]];

export default function Explore() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get("q") || "");
  const type = TYPES.some(([k]) => k === params.get("type")) ? params.get("type") : "all";
  const sort = params.get("sort") === "new" ? "new" : "popular";
  const go = (t, s) => setParams({ ...(t !== "all" && { type: t }), ...(s === "new" && { sort: s }) }, { replace: true });
  const setType = (t) => {
    go(t, sort);
    window.scrollTo({ top: 0, behavior: glide() });
  };
  const term = useDebounced(q.trim());
  // The search lives in the address, so going back from a result finds it again.
  useEffect(() => {
    setParams((old) => {
      const next = new URLSearchParams(old);
      if (term) next.set("q", term);
      else next.delete("q");
      return next;
    }, { replace: true });
  }, [term, setParams]);
  const feed = usePaged(async (offset) => {
    const r = await api(`/explore?offset=${offset || 0}&type=${type}&sort=${sort}`);
    return { items: r.items, next: r.next_offset };
  }, [type, sort], { keep: `explore:${type}:${sort}` });
  useScrollMemory(`explore:${type}:${sort}`, feed.items.length > 0);
  const sentinel = useOnScreen(() => !term && feed.hasMore && feed.more());
  const from = { type: "explore", kind: type, sort };
  const [shown, setShown] = useState([]);
  // Whatever the shelves above already show stays out of the grid below, unless that's in order of time.
  const posts = type === "all" && sort === "popular" ? feed.items.filter((p) => !shown.includes(p.id)) : feed.items;
  return (
    <div className="page wide-page explore">
      {!term && (
        <header className="explore-hero">
          <h1>{tr("Explore")}</h1>
          <p className="muted">{tr("Made by people, not machines. New work from people you don't follow yet.")}</p>
        </header>
      )}
      <div className="sticky-search glass">
        <SearchField value={q} onChange={setQ} placeholder={tr("Search videos, posts, people or #tags")} />
        {!term && <TypeChips value={type} onChange={setType} />}
      </div>
      {term ? (
        <SearchResults key={term} term={term} />
      ) : (
        <>
          {type === "all" ? <Discover onShown={setShown} onType={setType} /> : <FormatBanner fmt={type} />}
          <div className="ex-head fresh-head">
            <h2><Icon name="sparkles" size={18} /> {sort === "new" ? tr("Everything new") : tr("More to explore")}</h2>
            <SortPick value={sort} options={ORDERS} onChange={(s) => go(type, s)} />
          </div>
          <MixedGrid posts={posts} type={type} from={from} />
          {feed.loading && <TileSkeleton count={feed.items.length ? 4 : 8} />}
          {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
          {!feed.loading && !feed.error && feed.items.length === 0 && <div className="empty"><p className="strong">{tr("Nothing here yet")}</p><p>{tr("Posts from public accounts show up here.")}</p></div>}
          {!feed.loading && !feed.hasMore && feed.items.length > 0 && (
            <div className="ex-end">
              <p className="strong">{tr("That's everything for now")}</p>
              <p className="muted small">{tr("New work shows up here as people post it.")}</p>
            </div>
          )}
        </>
      )}
      <div ref={sentinel} />
    </div>
  );
}
