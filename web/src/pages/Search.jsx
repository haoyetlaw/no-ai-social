import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useDebounced, usePaged, useOnScreen } from "../lib/hooks";
import { FORMATS, FormatHead, MixedGrid, PhotoTile, Shelf, ShortCard, VideoRow, WordsCard } from "./Explore";
import { tr, trn } from "../lib/tr";
import Icon from "../components/Icon";
import PersonRow from "../components/PersonRow";
import LoadError from "../components/LoadError";
import { RowsSkeleton, TileSkeleton } from "../components/Skeleton";

/** The rounded search field used at the top of Search and Explore. */
export function SearchField({ value, onChange, autoFocus, placeholder = tr("Search videos, posts, people or #tags") }) {
  return (
    <div className="search-field">
      <Icon name="search" size={18} stroke={2} />
      <input type="search" autoFocus={autoFocus} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} aria-label={tr("Search")} />
      {value && (
        <button type="button" className="search-clear" onClick={() => onChange("")} aria-label={tr("Clear search")}>
          <Icon name="close" size={12} stroke={3} />
        </button>
      )}
    </div>
  );
}

const TABS = [
  ["top", tr("Top"), "sparkles"],
  ["people", tr("Accounts"), "users"],
  ["videos", tr("Videos"), "video"],
  ["shorts", tr("Shorts"), "reels"],
  ["photos", tr("Photos"), "camera"],
  ["words", tr("Words"), "pen"],
  ["tags", tr("Tags"), "hash"],
];

/**
 * "Top" results, grouped by format so a video never looks like a note:
 * video rows, a shelf of shorts, a wall of photos, then words on paper.
 */
function TopResults({ term, people, tags, onTab }) {
  const [found, setFound] = useState(null);
  useEffect(() => {
    let live = true;
    const q = encodeURIComponent(term);
    const kinds = ["videos", "shorts", "photos", "words"];
    Promise.all(kinds.map((t) => api(`/search/posts?q=${q}&type=${t}`).then((r) => r.items).catch(() => [])))
      .then((lists) => live && setFound(Object.fromEntries(kinds.map((k, i) => [k, lists[i]]))));
    return () => (live = false);
  }, [term]);
  const from = (kind) => ({ type: "search", q: term, kind });
  const more = (k, shown) => (found[k].length > shown ? () => onTab(k) : null);
  const none = found && Object.values(found).every((l) => !l.length);
  return (
    <div className="top-results">
      {people?.length > 0 && (
        <section className="ex-section">
          <div className="ex-head">
            <h2><Icon name="users" size={18} /> {tr("Accounts")}</h2>
            {people.length > 3 && <button type="button" className="see-all-btn" onClick={() => onTab("people")}>{tr("All accounts")} <Icon name="forward" size={16} /></button>}
          </div>
          <div className="card list-card top-people">{people.slice(0, 3).map((u) => <PersonRow key={u.id} user={u} />)}</div>
        </section>
      )}
      {tags?.length > 0 && !term.startsWith("#") && (
        <div className="tag-cloud top-tags">
          {tags.slice(0, 6).map((t) => (
            <Link key={t.tag} to={`/tags/${encodeURIComponent(t.tag)}`} className="tag-pill plain">#{t.tag} <span className="muted tiny">{t.post_count}</span></Link>
          ))}
        </div>
      )}
      {found === null && <div className="room-skeleton skeleton" />}
      {found?.videos.length > 0 && (
        <section className="ex-section fmt-room room-videos">
          <FormatHead fmt="videos" title={tr("Videos about “{term}”", { term })} onAll={more("videos", 4)} />
          <div className="video-rows">{found.videos.slice(0, 4).map((p) => <VideoRow key={p.id} p={p} from={from("videos")} />)}</div>
        </section>
      )}
      {found?.shorts.length > 0 && (
        <section className="ex-section fmt-room room-shorts">
          <FormatHead fmt="shorts" title={tr("Shorts")} onAll={more("shorts", 10)} />
          <Shelf className="shorts-shelf">{found.shorts.slice(0, 10).map((p) => <ShortCard key={p.id} p={p} from={from("shorts")} />)}</Shelf>
        </section>
      )}
      {found?.photos.length > 0 && (
        <section className="ex-section fmt-room room-photos">
          <FormatHead fmt="photos" title={tr("Photos")} onAll={more("photos", 10)} />
          <div className="photo-wall">{found.photos.slice(0, 10).map((p) => <PhotoTile key={p.id} p={p} from={from("photos")} />)}</div>
        </section>
      )}
      {found?.words.length > 0 && (
        <section className="ex-section fmt-room room-words">
          <FormatHead fmt="words" title={tr("Words")} onAll={more("words", 3)} />
          <div className="reading-grid">{found.words.slice(0, 3).map((p) => <WordsCard key={p.id} p={p} from={from("words")} />)}</div>
        </section>
      )}
      {none && !people?.length && (
        <div className="empty">
          <div className="empty-icon"><Icon name="search" size={40} stroke={1.4} /></div>
          <p className="strong">{tr("Nothing matches “{term}”", { term })}</p>
          <p className="muted">{tr("Try fewer words, a name, or a #tag.")}</p>
        </div>
      )}
      {none && people?.length > 0 && <p className="muted center">{tr("No posts match “{term}”.", { term })}</p>}
    </div>
  );
}

function PostResults({ term, type, limit }) {
  const feed = usePaged(async (offset) => {
    const r = await api(`/search/posts?q=${encodeURIComponent(term)}&type=${type}&offset=${offset || 0}`);
    return { items: r.items, next: r.next_offset };
  }, [term, type]);
  const sentinel = useOnScreen(() => !limit && feed.hasMore && feed.more());
  const items = limit ? feed.items.slice(0, limit) : feed.items;
  return (
    <>
      <MixedGrid posts={items} type={type} from={{ type: "search", q: term, kind: type }} />
      {feed.loading && <TileSkeleton count={feed.items.length ? 4 : 8} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && <p className="muted center">{tr("No posts match “{term}”.", { term })}</p>}
      <div ref={sentinel} />
    </>
  );
}

/** Results for a search term, split by kind like YouTube and X. */
export function SearchResults({ term }) {
  const [tab, setTab] = useState(term.startsWith("#") ? "tags" : "top");
  const [people, setPeople] = useState(null);
  const [tags, setTags] = useState(null);

  useEffect(() => {
    if (!term) return;
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setPeople(r)).catch(() => live && setPeople([]));
    api(`/search/tags?q=${encodeURIComponent(term)}`).then((r) => live && setTags(r)).catch(() => live && setTags([]));
    return () => (live = false);
  }, [term]);

  const peopleList = (list) =>
    list === null ? <RowsSkeleton count={4} /> : list.length ? list.map((u) => <PersonRow key={u.id} user={u} />) : <p className="muted">{tr("No accounts found.")}</p>;

  return (
    <div className="search-results">
      <div className="type-chips search-tabs" role="tablist" aria-label={tr("Kind of result")}>
        {TABS.map(([k, label, icon]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "chip on" : "chip"} onClick={() => setTab(k)}>
            <Icon name={icon} size={15} stroke={2} /> {label}
          </button>
        ))}
      </div>
      {tab === "top" && <TopResults term={term.replace(/^#/, "")} people={people} tags={tags} onTab={setTab} />}
      {tab === "people" && <div className="card list-card">{peopleList(people)}</div>}
      {["videos", "shorts", "photos", "words"].includes(tab) && <PostResults key={tab} term={term.replace(/^#/, "")} type={tab} />}
      {tab === "tags" && (
        <div className="card list-card">
          {tags === null ? (
            <RowsSkeleton count={4} avatar={36} />
          ) : tags.length ? (
            tags.map((t) => (
              <Link key={t.tag} to={`/tags/${encodeURIComponent(t.tag)}`} className="user-row plain">
                <span className="tag-icon"><Icon name="hash" size={20} /></span>
                <div><div className="strong">#{t.tag}</div><div className="muted small">{trn(t.post_count, "{n} post", "{n} posts")}</div></div>
              </Link>
            ))
          ) : (
            <p className="muted">{tr("No tags found.")}</p>
          )}
        </div>
      )}
    </div>
  );
}

const RECENT_KEY = "recent_searches";
const loadRecent = () => {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY)) || [];
  } catch {
    return [];
  }
};

/** What Search shows before you type: your recent searches and what people are talking about. */
function SearchStart({ onPick }) {
  const [recent, setRecent] = useState(loadRecent);
  const [tags, setTags] = useState(null);
  useEffect(() => {
    api("/tags/trending").then(setTags).catch(() => setTags([]));
  }, []);
  const forget = (t) => {
    const next = t ? recent.filter((x) => x !== t) : [];
    setRecent(next);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  };
  return (
    <div className="search-start">
      {recent.length > 0 && (
        <section>
          <div className="ex-head"><h2>{tr("Recent")}</h2><button type="button" className="small strong see-all plain-btn" onClick={() => forget(null)}>{tr("Clear all")}</button></div>
          <div className="recent-list">
            {recent.map((t) => (
              <div key={t} className="recent-item">
                <button type="button" className="recent-go" onClick={() => onPick(t)}><Icon name={t.startsWith("#") ? "hash" : "search"} size={16} /> {t}</button>
                <button type="button" className="icon-btn" aria-label={tr("Remove {word}", { word: t })} onClick={() => forget(t)}><Icon name="close" size={14} /></button>
              </div>
            ))}
          </div>
        </section>
      )}
      <section>
        <div className="ex-head"><h2>{tr("Browse by format")}</h2></div>
        <div className="format-doors">
          {Object.entries(FORMATS).map(([k, f]) => (
            <Link key={k} to={`/explore?type=${k}`} className={`format-door door-${k} plain`}>
              <span className="door-art" aria-hidden="true"><span /><span /><span /></span>
              <span className="door-label"><Icon name={f.icon} size={16} stroke={2.2} /> {f.label}</span>
              <span className="door-note">{f.note}</span>
            </Link>
          ))}
        </div>
      </section>
      {tags?.length > 0 && (
        <section>
          <div className="ex-head"><h2><Icon name="trending" size={18} /> {tr("Talked about this week")}</h2></div>
          <div className="tag-cloud">
            {tags.map((t) => (
              <button key={t.tag} type="button" className="tag-pill" onClick={() => onPick(`#${t.tag}`)}>
                #{t.tag} <span className="muted tiny">{t.post_count}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      {!recent.length && tags?.length === 0 && (
        <p className="muted center small">{tr("Find videos, shorts, photos and words by what they say, people by name, or anything by #tag.")}</p>
      )}
    </div>
  );
}

export default function Search() {
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get("q") || "");
  const term = useDebounced(q.trim());
  useEffect(() => setParams(term ? { q: term } : {}, { replace: true }), [term, setParams]);
  // Remember a search once it has settled for a moment, newest first.
  useEffect(() => {
    if (term.length < 2) return;
    const t = setTimeout(() => {
      const next = [term, ...loadRecent().filter((x) => x.toLowerCase() !== term.toLowerCase())].slice(0, 8);
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    }, 1500);
    return () => clearTimeout(t);
  }, [term]);

  return (
    <div className="page wide-page">
      <h1 className="large-title">{tr("Search")}</h1>
      <SearchField value={q} onChange={setQ} autoFocus />
      {term ? <SearchResults key={term} term={term} /> : <SearchStart onPick={setQ} />}
    </div>
  );
}
