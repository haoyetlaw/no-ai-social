import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useDebounced } from "../lib/hooks";
import { locale, tr } from "../lib/tr";
import Icon from "../components/Icon";
import HelpText, { Highlight } from "../components/HelpText";

const CATEGORY_ICON = {
  "getting-started": "sparkles",
  account: "key",
  privacy: "lock",
  posting: "image",
  messages: "messages",
  human: "seal",
  safety: "shield",
};

/** Help home: search, sections, the common questions, and a way to reach a person. */
export function HelpHome() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [q, setQ] = useState(params.get("q") || "");
  const cat = params.get("c") || "";
  useEffect(() => {
    api("/help").then(setData).catch((e) => setError(e.message));
  }, []);

  const shown = useMemo(() => (data?.articles || []).filter((a) => !cat || a.category === cat), [data, cat]);
  const catLabel = data?.categories.find((c) => c.key === cat)?.label;

  return (
    <div className="page help-page">
      <section className="help-hero">
        <span className="help-hero-icon"><Icon name="support" size={26} /></span>
        <h1 className="large-title">{tr("How can we help?")}</h1>
        <p className="muted">{tr("Search the help articles, or write to a person on the team.")}</p>
        <HelpSearch q={q} setQ={setQ} />
      </section>

      {!q.trim() && (
        <>
          <nav className="help-cats" aria-label={tr("Help sections")}>
            {data
              ? data.categories.filter((c) => c.count > 0).map((c) => (
                  <button
                    key={c.key}
                    className={cat === c.key ? "help-cat on" : "help-cat"}
                    aria-pressed={cat === c.key}
                    onClick={() => setParams(cat === c.key ? {} : { c: c.key })}
                  >
                    <Icon name={CATEGORY_ICON[c.key] || "book"} size={20} />
                    <span className="grow">{c.label}</span>
                    <span className="muted small">{c.count}</span>
                  </button>
                ))
              : Array.from({ length: 6 }, (_, i) => <span key={i} className="help-cat skeleton" aria-hidden />)}
          </nav>

          {error && <p role="alert" className="error center">{error}</p>}

          {cat ? (
            <section aria-labelledby="help-cat-title">
              <div className="row help-section-head">
                <h2 id="help-cat-title" className="grow">{catLabel}</h2>
                <button className="btn link small" onClick={() => setParams({})}>{tr("All topics")}</button>
              </div>
              <ArticleList items={shown} />
            </section>
          ) : (
            <>
              <section aria-labelledby="faq-title">
                <h2 id="faq-title" className="help-section-head">{tr("Common questions")}</h2>
                {data ? <Faqs items={data.faqs} /> : <ListSkeleton />}
              </section>
              <section aria-labelledby="all-title">
                <h2 id="all-title" className="help-section-head">{tr("All articles")}</h2>
                {data ? <ArticleList items={data.articles} /> : <ListSkeleton />}
              </section>
            </>
          )}
        </>
      )}

      <ContactCard />
    </div>
  );
}

function HelpSearch({ q, setQ }) {
  const typed = useDebounced(q.trim(), 200);
  const settled = useDebounced(q.trim(), 1200);
  const [hits, setHits] = useState(null);
  const logged = useRef("");
  useEffect(() => {
    if (!typed) {
      setHits(null);
      return;
    }
    const ctl = new AbortController();
    api(`/help/search?q=${encodeURIComponent(typed)}`, { signal: ctl.signal }).then((r) => setHits(r.items)).catch(() => {});
    return () => ctl.abort();
  }, [typed]);
  // Record whole searches (not every keystroke) so the team learns what's missing.
  useEffect(() => {
    if (settled.length >= 3 && logged.current !== settled) {
      logged.current = settled;
      api(`/help/search?q=${encodeURIComponent(settled)}&log=true`).catch(() => {});
    }
  }, [settled]);
  return (
    <div className="help-search-wrap">
      <label className="help-search">
        <Icon name="search" size={20} />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={tr("Try “reset password” or “private account”")}
          aria-label={tr("Search help")}
          autoComplete="off"
        />
        {q && <button className="icon-btn plain" aria-label={tr("Clear search")} onClick={() => setQ("")}><Icon name="close" size={18} /></button>}
      </label>
      {typed && (
        <div className="help-results" role="region" aria-live="polite" aria-label={tr("Search results")}>
          {hits === null ? (
            <ListSkeleton n={3} />
          ) : hits.length === 0 ? (
            <div className="help-empty">
              <p className="strong">{tr("No articles match “{typed}”.", { typed })}</p>
              <p className="muted">{tr("Try different words, or <a>ask the team</a>.", { a: (c) => <Link to={`/support/new?subject=${encodeURIComponent(typed)}`}>{c}</Link> })}</p>
            </div>
          ) : (
            hits.map((h) => (
              <Link key={h.slug} to={`/help/${h.slug}`} className="help-row plain">
                <b>{h.title}</b>
                <span className="muted small"><Highlight text={h.snippet || h.summary} /></span>
              </Link>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function Faqs({ items }) {
  if (!items.length) return <p className="muted">{tr("No questions yet.")}</p>;
  return (
    <div className="faq-list">
      {items.map((f) => (
        <details key={f.slug} className="faq">
          <summary>
            <span className="grow">{f.title}</span>
            <Icon name="chevronDown" size={18} className="faq-chevron" />
          </summary>
          <HelpText text={f.body} heading="h3" />
          <Link className="small" to={`/help/${f.slug}`}>{tr("Open as a page")}</Link>
        </details>
      ))}
    </div>
  );
}

function ArticleList({ items }) {
  if (!items.length) return <p className="muted">{tr("Nothing here yet.")}</p>;
  return (
    <div className="help-list">
      {items.map((a) => (
        <Link key={a.slug} to={`/help/${a.slug}`} className="help-row plain">
          <b>{a.title}</b>
          {a.summary && <span className="muted small">{a.summary}</span>}
        </Link>
      ))}
    </div>
  );
}

function ListSkeleton({ n = 4 }) {
  return (
    <div className="help-list" aria-hidden>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="help-row">
          <span className="skeleton sk-line" style={{ maxWidth: "55%" }} />
          <span className="skeleton sk-line" style={{ maxWidth: "85%", height: 10 }} />
        </div>
      ))}
    </div>
  );
}

function ContactCard() {
  const { user } = useAuth();
  return (
    <section className="help-contact">
      <Icon name="messages" size={26} />
      <div className="grow">
        <b>{tr("Still stuck?")}</b>
        <p className="muted small">{tr("A person on the team reads every message, usually within a day.")}</p>
      </div>
      <div className="row gap wrap">
        {user && <Link className="btn small" to="/support">{tr("Your tickets")}</Link>}
        <Link className="btn primary small" to="/support/new">{tr("Contact support")}</Link>
      </div>
      <p className="muted small help-legal"><Link to="/privacy">{tr("Privacy policy")}</Link> · <Link to="/terms">{tr("Terms of use")}</Link></p>
    </section>
  );
}

/** One article, with a "was this helpful?" vote and related reading. */
export function HelpArticle() {
  const { slug } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [vote, setVote] = useState(null);
  useEffect(() => {
    setData(null);
    setError("");
    setVote(null);
    api(`/help/articles/${encodeURIComponent(slug)}`).then(setData).catch((e) => setError(e.message));
  }, [slug]);
  const send = (helpful) => {
    setVote(helpful);
    api(`/help/articles/${encodeURIComponent(slug)}/feedback`, { method: "POST", body: { helpful } }).catch(() => {});
  };
  const a = data?.article;
  return (
    <div className="page help-page">
      <nav className="help-crumbs small" aria-label={tr("Breadcrumb")}>
        <Link to="/help">{tr("Help")}</Link>
        {a && (
          <>
            <span aria-hidden>/</span>
            <Link to={`/help?c=${a.category}`}>{data.category_label}</Link>
          </>
        )}
      </nav>
      {error && (
        <div className="help-empty">
          <p className="strong">{error}</p>
          <Link className="btn small" to="/help">{tr("Back to Help")}</Link>
        </div>
      )}
      {!a && !error && (
        <div aria-hidden>
          <span className="skeleton sk-line" style={{ display: "block", height: 30, maxWidth: "70%", marginBottom: 16 }} />
          {Array.from({ length: 5 }, (_, i) => <span key={i} className="skeleton sk-line" style={{ display: "block", maxWidth: `${90 - i * 8}%`, marginBottom: 12 }} />)}
        </div>
      )}
      {a && (
        <article className="help-article">
          <h1 className="large-title">{a.title}</h1>
          {a.summary && <p className="help-lede">{a.summary}</p>}
          <HelpText text={a.body} />
          <p className="muted tiny">{tr("Updated {date}", { date: new Date(a.updated_at).toLocaleDateString(locale) })}</p>
          <div className="help-vote" role="group" aria-label={tr("Was this helpful?")}>
            {vote === null ? (
              <>
                <span>{tr("Was this helpful?")}</span>
                <button className="btn small" onClick={() => send(true)}><Icon name="thumbUp" size={16} /> {tr("Yes")}</button>
                <button className="btn small" onClick={() => send(false)}><Icon name="thumbDown" size={16} /> {tr("No")}</button>
              </>
            ) : vote ? (
              <span role="status">{tr("Thanks for letting us know.")}</span>
            ) : (
              <span role="status">
                {tr("Sorry it didn't help. <a>Ask the team</a> and a person will reply.", { a: (c) => <Link to={`/support/new?subject=${encodeURIComponent(a.title)}`}>{c}</Link> })}
              </span>
            )}
          </div>
          {data.related.length > 0 && (
            <section>
              <h2 className="help-section-head">{tr("Related")}</h2>
              <ArticleList items={data.related} />
            </section>
          )}
        </article>
      )}
      <ContactCard />
    </div>
  );
}
