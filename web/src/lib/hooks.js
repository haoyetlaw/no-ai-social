import { useCallback, useEffect, useRef, useState } from "react";

// Lists kept in memory for a few minutes, so going back to a feed shows it exactly as you
// left it instead of reloading from the top.
const kept = new Map();
const KEEP_MS = 10 * 60 * 1000;
const fresh = (key) => {
  const k = key && kept.get(key);
  return k && Date.now() - k.at < KEEP_MS ? k : null;
};

/**
 * Loads pages from a cursor- or offset-based endpoint.
 * fetchPage(cursor) must resolve to { items, next } where next is null at the end.
 * Pass `keep` (a string naming the list) to remember what was loaded across page changes.
 */
export function usePaged(fetchPage, deps, { keep } = {}) {
  const [items, setItems] = useState(() => fresh(keep)?.items || []);
  const [next, setNext] = useState(() => (fresh(keep) ? fresh(keep).next : undefined));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const gen = useRef(0);
  const restored = useRef(!!fresh(keep));

  const load = useCallback(
    async (cursor, reset) => {
      const my = ++gen.current;
      setLoading(true);
      setError("");
      try {
        const page = await fetchPage(cursor);
        if (my !== gen.current) return;
        setItems((old) => (reset ? page.items : [...old, ...page.items]));
        setNext(page.next ?? null);
      } catch (e) {
        if (my === gen.current) setError(e.message);
      } finally {
        if (my === gen.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    deps
  );

  useEffect(() => {
    if (restored.current) {
      restored.current = false;
      return;
    }
    setItems([]);
    setNext(undefined);
    load(undefined, true);
  }, [load]);

  useEffect(() => {
    if (keep && next !== undefined) kept.set(keep, { ...(kept.get(keep) || {}), items, next, at: Date.now() });
  }, [keep, items, next]);

  const more = useCallback(() => {
    if (!loading && next) load(next, false);
  }, [loading, next, load]);

  return { items, setItems, loading, error, hasMore: next !== null, more, reload: () => load(undefined, true) };
}

/** Calls onVisible when the element scrolls into view. */
export function useOnScreen(onVisible, { rootMargin = "600px", once = false } = {}) {
  const ref = useRef(null);
  const cb = useRef(onVisible);
  cb.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          cb.current();
          if (once) io.disconnect();
        }
      },
      { rootMargin }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [rootMargin, once]);
  return ref;
}

export function useDebounced(value, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Puts the window back where it was the last time this list was on screen.
 * `ready` should turn true once the remembered items have rendered.
 */
export function useScrollMemory(keep, ready) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !ready) return;
    done.current = true;
    const y = kept.get(keep)?.scrollY;
    if (y) requestAnimationFrame(() => window.scrollTo(0, y));
  }, [keep, ready]);
  useEffect(() => {
    const save = () => {
      const k = kept.get(keep);
      if (k) k.scrollY = window.scrollY;
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => window.removeEventListener("scroll", save);
  }, [keep]);
}
