import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useDebounced, usePaged, useOnScreen } from "../lib/hooks";
import { FORMATS, formatOf, FormatHead, MixedGrid, PhotoTile, Shelf, ShortCard, VideoRow, WordsCard } from "./Explore";
import { tr, trn } from "../lib/tr";
import Icon from "../components/Icon";
import PersonRow from "../components/PersonRow";
import SortPick from "../components/SortPick";
import { SeriesCard } from "../components/Series";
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
  ["series", tr("Series"), "playlist"],
  ["tags", tr("Tags"), "hash"],
];

const KINDS = ["videos", "shorts", "photos", "words"];
const ORDERS = [["best", tr("Best match")], ["new", tr("Newest")]];

/** Says so when the results aren't for exactly what was typed. */
function Meant({ term, corrected, some }) {
  if (corrected) return <p className="search-note" role="status">{tr("Nothing matches “{term}”. Showing results for <b>{word}</b> instead.", { term, word: corrected, b: (w) => <b>{w}</b> })}</p>;
  if (some) return <p className="search-note" role="status">{tr("No post has all of “{term}”. These have some of it.", { term })}</p>;
  return null;
}

/** Over a list of people whose names only come close. */
const closeNames = (people, term) => people?.[0]?.similar && <p className="search-note">{tr("Nobody is called “{term}”. These names are close.", { term })}</p>;

/**
 * "Top" results, grouped by format so a video never looks like a note:
 * video rows, a shelf of shorts, a wall of photos, then words on paper.
 */
/** `failed`: why some of it couldn't load. Then it doesn't say that nothing matches. */
function TopResults({ term, people, tags, series, failed, onFail, onRetry, onTab }) {
  const [found, setFound] = useState(null);
  useEffect(() => {
    let live = true;
    const show = (r) => live && setFound({
      ...Object.fromEntries(KINDS.map((k) => [k, r.items.filter((p) => formatOf(p) === k)])),
      corrected: r.corrected,
      some: r.match === "some",
    });
    api(`/search/top?q=${encodeURIComponent(term)}`).then(show).catch((e) => {
      if (!live) return;
      show({ items: [] });
      onFail(e.message);
    });
    return () => (live = false);
  }, [term, onFail]);
  const from = (kind) => ({ type: "search", q: term, kind });
  const more = (k, shown) => (found[k].length > shown ? () => onTab(k) : null);
  const none = found && KINDS.every((k) => !found[k].length);
  const waiting = !found || !people || !series;
  return (
    <div className="top-results">
      {people?.length > 0 && (
        <section className="ex-section">
          <div className="ex-head">
            <h2><Icon name="users" size={18} /> {tr("Accounts")}</h2>
            {people.length > 3 && <button type="button" className="see-all-btn" onClick={() => onTab("people")}>{tr("All accounts")} <Icon name="forward" size={16} /></button>}
          </div>
          {closeNames(people, term)}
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
      {found && !none && <Meant term={term} corrected={found.corrected} some={found.some} />}
      {found?.videos.length > 0 && (
        <section className="ex-section fmt-room room-videos">
          <FormatHead fmt="videos" title={tr("Videos about “{term}”", { term: found.corrected || term })} onAll={more("videos", 4)} />
          <div className="video-rows">{found.videos.slice(0, 4).map((p) => <VideoRow key={p.id} p={p} from={from("videos")} />)}</div>
        </section>
      )}
      {found && series?.items.length > 0 && (
        <section className="ex-section">
          <div className="ex-head">
            <h2><Icon name="playlist" size={18} /> {tr("Series")}</h2>
            {series.items.length > 4 && <button type="button" className="see-all-btn" onClick={() => onTab("series")}>{tr("All series")} <Icon name="forward" size={16} /></button>}
          </div>
          {none && <Meant term={term} corrected={series.corrected} />}
          <div className="series-grid">{series.items.slice(0, 4).map((x) => <SeriesCard key={x.id} series={x} author={x.author} />)}</div>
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
      {failed && !waiting && <LoadError message={failed} onRetry={onRetry} />}
      {none && !failed && !waiting && !people.length && !series.items.length && (
        <div className="empty">
          <div className="empty-icon"><Icon name="search" size={40} stroke={1.4} /></div>
          <p className="strong">{tr("Nothing matches “{term}”", { term })}</p>
          <p className="muted">{tr("Try fewer words, a name, or a #tag.")}</p>
        </div>
      )}
      {none && !failed && !waiting && (people.length > 0 || series.items.length > 0) && <p className="muted center">{tr("No posts match “{term}”.", { term })}</p>}
    </div>
  );
}

function PostResults({ term, type }) {
  const [sort, setSort] = useState("best");
  const [meant, setMeant] = useState(null);
  const feed = usePaged(async (offset) => {
    const r = await api(`/search/posts?q=${encodeURIComponent(term)}&type=${type}&sort=${sort}&offset=${offset || 0}`);
    setMeant({ corrected: r.corrected, some: r.match === "some" });
    return { items: r.items, next: r.next_offset };
  }, [term, type, sort]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <>
      {(feed.items.length > 1 || sort !== "best") && <div className="sort-row"><SortPick value={sort} options={ORDERS} onChange={setSort} /></div>}
      {feed.items.length > 0 && <Meant term={term} {...meant} />}
      <MixedGrid posts={feed.items} type={type} from={{ type: "search", q: term, kind: type, sort }} />
      {feed.loading && <TileSkeleton count={feed.items.length ? 4 : 8} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && <p className="muted center">{tr("No posts match “{term}”.", { term })}</p>}
      <div ref={sentinel} />
    </>
  );
}

function SeriesResults({ term }) {
  const [corrected, setCorrected] = useState(null);
  const feed = usePaged(async (offset) => {
    const r = await api(`/search/series?q=${encodeURIComponent(term)}&offset=${offset || 0}`);
    setCorrected(r.corrected);
    return { items: r.items, next: r.next_offset };
  }, [term]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <>
      {feed.items.length > 0 && <Meant term={term} corrected={corrected} />}
      <div className="series-grid">{feed.items.map((x) => <SeriesCard key={x.id} series={x} author={x.author} />)}</div>
      {feed.loading && <TileSkeleton count={4} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && <p className="muted center">{tr("No series match “{term}”.", { term })}</p>}
      <div ref={sentinel} />
    </>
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

/** Results for a search term, split by kind like YouTube and X. */
export function SearchResults({ term }) {
  const [tab, setTab] = useState(term.startsWith("#") ? "tags" : "top");
  const [people, setPeople] = useState(null);
  const [tags, setTags] = useState(null);
  const [series, setSeries] = useState(null);
  const [failed, setFailed] = useState("");
  const [attempt, setAttempt] = useState(0);
  const plain = term.replace(/^#/, "");
  const again = () => {
    setFailed("");
    setPeople(null);
    setTags(null);
    setSeries(null);
    setAttempt((n) => n + 1);
  };

  useEffect(() => {
    if (!term) return;
    let live = true;
    const none = { items: [] };
    const empty = (put, nothing) => (e) => {
      if (!live) return;
      put(nothing);
      setFailed(e.message);
    };
    if (plain) api(`/search/series?q=${encodeURIComponent(plain)}`).then((r) => live && setSeries(r)).catch(empty(setSeries, none));
    else setSeries(none);
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setPeople(r)).catch(empty(setPeople, []));
    api(`/search/tags?q=${encodeURIComponent(term)}`).then((r) => live && setTags(r)).catch(empty(setTags, []));
    return () => (live = false);
  }, [term, plain, attempt]);

  // Remember a search once it has settled for a moment, newest first.
  useEffect(() => {
    if (term.length < 2) return;
    const t = setTimeout(() => {
      const next = [term, ...loadRecent().filter((x) => x.toLowerCase() !== term.toLowerCase())].slice(0, 8);
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    }, 1500);
    return () => clearTimeout(t);
  }, [term]);

  const peopleList = (list) =>
    list === null ? <RowsSkeleton count={4} /> : list.length ? list.map((u) => <PersonRow key={u.id} user={u} />) : failed ? <LoadError message={failed} onRetry={again} /> : <p className="muted">{tr("No accounts found.")}</p>;

  return (
    <div className="search-results">
      <div className="type-chips search-tabs" role="tablist" aria-label={tr("Kind of result")}>
        {TABS.map(([k, label, icon]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "chip on" : "chip"} onClick={() => setTab(k)}>
            <Icon name={icon} size={15} stroke={2} /> {label}
          </button>
        ))}
      </div>
      {tab === "top" && <TopResults key={attempt} term={plain} failed={failed} onFail={setFailed} onRetry={again} people={people} tags={tags} series={series} onTab={setTab} />}
      {tab === "people" && closeNames(people, term)}
      {tab === "people" && <div className="card list-card">{peopleList(people)}</div>}
      {KINDS.includes(tab) && <PostResults key={tab} term={plain} type={tab} />}
      {tab === "series" && <SeriesResults term={plain} />}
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
          ) : failed ? (
            <LoadError message={failed} onRetry={again} />
          ) : (
            <p className="muted">{tr("No tags found.")}</p>
          )}
        </div>
      )}
    </div>
  );
}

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

  return (
    <div className="page wide-page">
      <h1 className="large-title">{tr("Search")}</h1>
      <SearchField value={q} onChange={setQ} autoFocus />
      {term ? <SearchResults key={term} term={term} /> : <SearchStart onPick={setQ} />}
    </div>
  );
}
