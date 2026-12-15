import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useDebounced, usePaged, useOnScreen } from "../lib/hooks";
import { MixedGrid } from "./Explore";
import { plural } from "../lib/format";
import Icon from "../components/Icon";
import PersonRow from "../components/PersonRow";

/** The rounded search field used at the top of Search and Explore. */
export function SearchField({ value, onChange, autoFocus, placeholder = "Search videos, posts, people or #tags" }) {
  return (
    <div className="search-field">
      <Icon name="search" size={18} stroke={2} />
      <input type="search" autoFocus={autoFocus} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} aria-label="Search" />
      {value && (
        <button type="button" className="search-clear" onClick={() => onChange("")} aria-label="Clear search">
          <Icon name="close" size={12} stroke={3} />
        </button>
      )}
    </div>
  );
}

const TABS = [
  ["top", "Top"],
  ["people", "Accounts"],
  ["videos", "Videos"],
  ["shorts", "Shorts"],
  ["photos", "Photos"],
  ["words", "Words"],
  ["tags", "Tags"],
];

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
      {feed.loading && <p className="muted center">Searching…</p>}
      {!feed.loading && feed.items.length === 0 && <p className="muted center">No posts match “{term}”.</p>}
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
    list === null ? <p className="muted">Searching…</p> : list.length ? list.map((u) => <PersonRow key={u.id} user={u} />) : <p className="muted">No accounts found.</p>;

  return (
    <div className="search-results">
      <div className="type-chips search-tabs" role="tablist">
        {TABS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "chip on" : "chip"} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === "top" && (
        <>
          {people?.length > 0 && (
            <div className="card list-card top-people">
              <div className="section-label">Accounts</div>
              {people.slice(0, 3).map((u) => <PersonRow key={u.id} user={u} />)}
              {people.length > 3 && <button className="btn link small" onClick={() => setTab("people")}>See all accounts</button>}
            </div>
          )}
          <PostResults term={term.replace(/^#/, "")} type="all" />
        </>
      )}
      {tab === "people" && <div className="card list-card">{peopleList(people)}</div>}
      {["videos", "shorts", "photos", "words"].includes(tab) && <PostResults key={tab} term={term.replace(/^#/, "")} type={tab} />}
      {tab === "tags" && (
        <div className="card list-card">
          {tags === null ? (
            <p className="muted">Searching…</p>
          ) : tags.length ? (
            tags.map((t) => (
              <Link key={t.tag} to={`/tags/${encodeURIComponent(t.tag)}`} className="user-row plain">
                <span className="tag-icon"><Icon name="hash" size={20} /></span>
                <div><div className="strong">#{t.tag}</div><div className="muted small">{plural(t.post_count, "post")}</div></div>
              </Link>
            ))
          ) : (
            <p className="muted">No tags found.</p>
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
          <div className="ex-head"><h2>Recent</h2><button type="button" className="small strong see-all plain-btn" onClick={() => forget(null)}>Clear all</button></div>
          <div className="recent-list">
            {recent.map((t) => (
              <div key={t} className="recent-item">
                <button type="button" className="recent-go" onClick={() => onPick(t)}><Icon name={t.startsWith("#") ? "hash" : "search"} size={16} /> {t}</button>
                <button type="button" className="icon-btn" aria-label={`Remove ${t}`} onClick={() => forget(t)}><Icon name="close" size={14} /></button>
              </div>
            ))}
          </div>
        </section>
      )}
      {tags?.length > 0 && (
        <section>
          <div className="ex-head"><h2><Icon name="trending" size={18} /> Talked about this week</h2></div>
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
        <div className="empty">
          <div className="empty-icon"><Icon name="search" size={40} stroke={1.4} /></div>
          <p className="muted">Find videos, shorts, photos and posts by their words, people by name, or anything by #tag.</p>
        </div>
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
      <h1 className="large-title">Search</h1>
      <SearchField value={q} onChange={setQ} autoFocus />
      {term ? <SearchResults key={term} term={term} /> : <SearchStart onPick={setQ} />}
    </div>
  );
}
