import { lazy, Suspense } from "react";

// Pages load on first visit instead of all up front, so the first screen appears sooner.
// Each page waits inside its own boundary, so the sidebar and header stay put while it loads.
export function lazyPage(load) {
  const Page = lazy(load);
  function LazyPage(props) {
    return (
      <Suspense fallback={<div className="page-loading" aria-busy="true" aria-label="Loading" />}>
        <Page {...props} />
      </Suspense>
    );
  }
  return LazyPage;
}
