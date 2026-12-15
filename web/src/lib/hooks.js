import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Loads pages from a cursor- or offset-based endpoint.
 * fetchPage(cursor) must resolve to { items, next } where next is null at the end.
 */
export function usePaged(fetchPage, deps) {
  const [items, setItems] = useState([]);
  const [next, setNext] = useState(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const gen = useRef(0);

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
    setItems([]);
    setNext(undefined);
    load(undefined, true);
  }, [load]);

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
