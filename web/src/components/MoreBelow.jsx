import { useCallback, useEffect, useRef, useState } from "react";
import { pagesFor } from "../lib/sources";
import { useOnScreen } from "../lib/hooks";
import { tr } from "../lib/tr";
import LoadError from "./LoadError";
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
  const [error, setError] = useState("");
  const seen = useRef(new Set([exclude]));

  const load = useCallback(async () => {
    if (busy || done) return;
    const src = sources.current[stage];
    if (!src) return setDone(true);
    setBusy(true);
    setError("");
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
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [busy, done, stage, cursor]);

  // The first page loads on its own; the rest load on scroll.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    load();
  }, [load]);
  const sentinel = useOnScreen(() => started.current && !error && load());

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
      {error && <LoadError message={error} onRetry={load} />}
      {done && groups.length > 0 && <p className="muted center small more-end">{tr("That's everything for now.")}</p>}
      <div ref={sentinel} />
    </section>
  );
}
