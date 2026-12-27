import { useEffect, useState } from "react";
import Icon from "./Icon";
import { tr } from "../lib/tr";

/**
 * Links to photos and videos stop working after 12 to 24 hours. A page left open that long shows
 * gaps where new ones should load, so say why and offer to reload. It's the person's choice,
 * because they may be in the middle of writing something.
 */
export default function StaleLinks() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const onError = (e) => {
      const src = e.target?.currentSrc || e.target?.src;
      if (typeof src !== "string" || !src.includes("/media/")) return;
      const until = Number(src.match(/[?&]e=(\d+)/)?.[1]);
      if (until && until * 1000 < Date.now()) setStale(true);
    };
    // Loading errors don't bubble, but they can be caught on the way down.
    window.addEventListener("error", onError, true);
    return () => window.removeEventListener("error", onError, true);
  }, []);
  if (!stale) return null;
  return (
    <div className="stale-links" role="status">
      <span>{tr("This page has been open for a while. Reload it to see its photos and videos.")}</span>
      <button className="btn small primary" onClick={() => location.reload()}>{tr("Reload")}</button>
      <button className="icon-btn" aria-label={tr("Not now")} onClick={() => setStale(false)}><Icon name="close" size={16} /></button>
    </div>
  );
}
