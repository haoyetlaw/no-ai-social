import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { keep as remember, keptFresh, keptRaw } from "./cache";

/** What tells one item of a list from another. The same post can be there again as someone's repost. */
const keyOf = (item) => (item.type === "post" ? `${item.post.id} ${item.post.reposted_by?.id || ""}` : item.type === "ad" ? undefined : item.id);

/** Items move while someone scrolls, so the next page can start with some that are already here. */
function append(before, page) {
  const there = new Set(before.map(keyOf));
  return [...before, ...page.filter((i) => keyOf(i) === undefined || !there.has(keyOf(i)))];
}

/**
 * Loads pages from a cursor- or offset-based endpoint.
 * fetchPage(cursor) must resolve to { items, next } where next is null at the end.
 * Pass `keep` (a string naming the list) to remember what was loaded across page changes, and
 * `restore: false` to load it afresh this time (it's still remembered for next time).
 * `early`: items from an earlier visit to show until the first page is here. `settle(early, items, more)`
 * may then say what to show instead of just that page.
 */
export function usePaged(fetchPage, deps, { keep, restore = true, early = null, settle } = {}) {
  const [saved] = useState(() => (restore ? keptFresh(keep) : null));
  const [items, setItems] = useState(() => saved?.items || early || []);
  // Loading from the very first render, so "nothing here" never flashes before the list arrives.
  const [loading, setLoading] = useState(!saved);
  const [error, setError] = useState("");
  const gen = useRef(0);
  const restored = useRef(!!saved);
  // Still showing only what the last visit left.
  const [old, setOld] = useState(!saved && !!early?.length);
  const keepEarly = useRef(old);
  const showing = useRef(null);
  showing.current = old ? items : null;
  const settled = useRef(settle);
  settled.current = settle;

  const load = useCallback(
    async (cursor, reset) => {
      const my = ++gen.current;
      setLoading(true);
      setError("");
      try {
        const page = await fetchPage(cursor);
        if (my !== gen.current) return;
        const first = reset && showing.current && settled.current?.(showing.current, page.items, !!page.next);
        setItems((before) => (first || (reset ? page.items : append(before, page.items))));
        setOld(false);
        setPlace({ of: load, next: page.next ?? null });
      } catch (e) {
        if (my === gen.current) setError(e.message);
      } finally {
        if (my === gen.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    deps
  );
  // Where the next page starts, and in which list: when `deps` change, the place in the last one
  // no longer counts. Used even once more, its second page would arrive instead of the new first one.
  const [place, setPlace] = useState(() => ({ of: load, next: saved ? saved.next : undefined }));
  const next = place.of === load ? place.next : undefined;

  useEffect(() => {
    if (restored.current) {
      restored.current = false;
      return;
    }
    if (keepEarly.current) keepEarly.current = false;
    else {
      setItems([]);
      setOld(false);
    }
    setPlace({ of: load, next: undefined });
    load(undefined, true);
  }, [load]);

  useEffect(() => {
    if (keep && next !== undefined) remember(keep, { items, next });
  }, [keep, items, next]);

  const more = useCallback(() => {
    if (!loading && !error && next) load(next, false);
  }, [loading, error, next, load]);

  // After a failure, "Try again" picks up where the list stopped instead of starting over.
  const retry = useCallback(() => load(next || undefined, !next), [load, next]);

  // Nobody has to press it when the connection comes back by itself.
  useEffect(() => {
    if (!error) return;
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [error, retry]);

  return { items, setItems, loading, error, old, hasMore: next !== null, more, retry, reload: () => load(undefined, true) };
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
  // The observer only speaks up when the element comes into view. If it's still in view after
  // the list grew (a tall screen, short items), ask again.
  useEffect(() => {
    if (once || !ref.current) return;
    if (ref.current.getBoundingClientRect().top < window.innerHeight + (parseInt(rootMargin, 10) || 0)) cb.current();
  });
  return ref;
}

/** True while a CSS media query matches, such as "(min-width: 900px)". */
export function useMedia(query) {
  return useSyncExternalStore(
    useCallback((changed) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", changed);
      return () => m.removeEventListener("change", changed);
    }, [query]),
    () => window.matchMedia(query).matches
  );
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
 * `restore: false` starts at the top this time.
 */
export function useScrollMemory(keep, ready, restore = true) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !ready) return;
    done.current = true;
    const y = restore && keptRaw(keep)?.scrollY;
    if (y) requestAnimationFrame(() => window.scrollTo(0, y));
  }, [keep, ready, restore]);
  useEffect(() => {
    const save = () => {
      const k = keptRaw(keep);
      if (k) k.scrollY = window.scrollY;
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => window.removeEventListener("scroll", save);
  }, [keep]);
}

/** When the first of these chats that are muted for a while isn't any more, or null. */
export const nextSound = (chats) => chats.reduce((first, c) => (c.muted && c.muted_until && (!first || c.muted_until < first) ? c.muted_until : first), null);

const LONGEST_WAIT = 2 ** 31 - 1; // what a browser's timer can count to

/** Calls `fn` a moment after a time (an ISO string), while the page is open. Null for never. */
export function useWhen(at, fn) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    if (!at) return;
    const wait = new Date(at) - Date.now() + 1000;
    if (wait > LONGEST_WAIT) return;
    const t = setTimeout(() => latest.current(), Math.max(1000, wait));
    return () => clearTimeout(t);
  }, [at]);
}
