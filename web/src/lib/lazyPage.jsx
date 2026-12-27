import { lazy, Suspense, useEffect, useRef, useState } from "react";
import LoadError from "../components/LoadError";
import { toast } from "./toast";
import { tr } from "./tr";

// Pages load on first visit instead of all up front, so the first screen appears sooner.
// Each page waits inside its own boundary, so the sidebar and header stay put while it loads.
// When the code can't be fetched (offline, or the site was updated since this tab opened),
// the page says so instead of taking the whole app down.
export function lazyPage(load) {
  const Page = lazy(() => load().catch(() => ({ default: CantLoadPage })));
  function LazyPage(props) {
    return (
      <Suspense fallback={<div className="page-loading" aria-busy="true" aria-label={tr("Loading")} />}>
        <Page {...props} />
      </Suspense>
    );
  }
  return LazyPage;
}

/**
 * Reloading gets the page's current files. Safari would use its failed copy again, so the
 * files this tab asked for are fetched anew first.
 */
async function startOver() {
  const files = performance.getEntriesByType("resource").map((r) => r.name).filter((url) => url.startsWith(`${window.location.origin}/assets/`) && url.endsWith(".js"));
  await Promise.allSettled([...new Set(files)].map((url) => fetch(url, { cache: "reload" })));
  window.location.reload();
}

const CantLoadPage = () => <LoadError message={tr("This page couldn't load")} onRetry={startOver} />;

/**
 * The same for a window opened with a button, which needs an `onClose`. `preload()` gets it
 * ready ahead of time. A failed load isn't kept, so the next click tries again.
 */
export function lazyWindow(load) {
  let Ready = null;
  let loading = null;
  const get = () => (loading ||= load().then((m) => (Ready = m.default)).catch(() => (loading = null)));
  function LazyWindow(props) {
    const [Window, setWindow] = useState(() => Ready);
    const close = useRef(props.onClose);
    useEffect(() => {
      let open = true;
      get().then((W) => {
        if (!open) return;
        if (W) return setWindow(() => W);
        toast(tr("That couldn't open. Check your connection, or reload the page"));
        close.current();
      });
      return () => (open = false);
    }, []);
    return Window && <Window {...props} />;
  }
  LazyWindow.preload = get;
  return LazyWindow;
}
