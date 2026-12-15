import { useCallback, useEffect, useRef, useState } from "react";
import { pagesFor } from "../lib/sources";
import { useOnScreen } from "../lib/hooks";
import PostCard from "./PostCard";
import { FeedSkeleton } from "./Skeleton";

/**
 * The feed that keeps going under an open post. It works through the sources
 * in order (say, the rest of a profile, then explore) and skips anything
 * already shown.
 */
export default function MoreBelow({ from, exclude }) {
  const sources = useRef(pagesFor(from));
  const [groups, setGroups] = useState([]); // {title, posts}
  const [stage, setStage] = useState(0);
  const [cursor, setCursor] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const seen = useRef(new Set([exclude]));

  const load = useCallback(async () => {
    if (busy || done) return;
    const src = sources.current[stage];
    if (!src) return setDone(true);
    setBusy(true);
    try {
      const page = await src.fetch(cursor);
      const fresh = page.items.filter((p) => !seen.current.has(p.id));
      fresh.forEach((p) => seen.current.add(p.id));
      if (fresh.length) {
        setGroups((g) => (g.length && g[g.length - 1].stage === stage ? [...g.slice(0, -1), { ...g[g.length - 1], posts: [...g[g.length - 1].posts, ...fresh] }] : [...g, { stage, title: src.title, posts: fresh }]));
      }
      if (page.next === null || page.next === undefined || page.items.length === 0) {
        setStage((s) => s + 1);
        setCursor(undefined);
        if (stage + 1 >= sources.current.length) setDone(true);
      } else {
        setCursor(page.next);
      }
    } catch {
      setDone(true);
    } finally {
      setBusy(false);
    }
  }, [busy, done, stage, cursor]);

  useEffect(() => {
    load();
    // Only the first page loads on its own; the rest load on scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const sentinel = useOnScreen(() => load());
  // The observer only fires when the end comes into view, so keep loading
  // while it is still in view (for example after a page that was all repeats).
  useEffect(() => {
    if (busy || done || !sentinel.current) return;
    if (sentinel.current.getBoundingClientRect().top < window.innerHeight + 600) load();
  }, [stage, cursor, busy, done, load, sentinel]);

  return (
    <section className="more-below">
      {groups.map((g) => (
        <div key={g.stage}>
          <h2 className="more-title"><span>{g.title}</span></h2>
          <div className="more-feed">
            {g.posts.map((p) => <PostCard key={p.id} post={p} />)}
          </div>
        </div>
      ))}
      {busy && <FeedSkeleton count={1} />}
      {done && groups.length > 0 && <p className="muted center small more-end">That's everything for now.</p>}
      <div ref={sentinel} />
    </section>
  );
}
