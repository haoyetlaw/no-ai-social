import { api } from "../lib/api";
import { useOnScreen } from "../lib/hooks";
import { tr } from "../lib/tr";
import { AutoVideo } from "./PostMedia";

/** A sponsored item. Counts an impression when half of it is on screen. */
export default function AdCard({ ad, variant = "feed" }) {
  const ref = useOnScreen(() => api(`/ads/${ad.id}/impression`, { method: "POST" }).catch(() => {}), { rootMargin: "0px", once: true });
  const click = () => api(`/ads/${ad.id}/click`, { method: "POST" }).catch(() => {});
  const media = ad.media_url && (ad.media_type === "video"
    ? <AutoVideo media={{ url: ad.media_url }} />
    : <img src={ad.media_url} alt="" loading="lazy" />);
  return (
    <article className={variant === "reel" ? "ad-card reel-ad" : "post-card ad-card"} ref={ref}>
      <div className="post-head">
        <span className="avatar avatar-fallback" style={{ width: 34, height: 34, fontSize: 14 }}>{ad.advertiser.charAt(0)}</span>
        <div className="grow">
          <div className="strong">{ad.advertiser}</div>
          <div className="muted tiny">{tr("Sponsored")}</div>
        </div>
      </div>
      {media && <div className="ad-media">{media}</div>}
      <a className="ad-cta" href={ad.cta_url} target="_blank" rel="noopener noreferrer sponsored" onClick={click}>
        <span>{ad.cta_label}</span><span>›</span>
      </a>
      <div className="post-body">
        <div className="strong">{ad.headline}</div>
        {ad.body && <div>{ad.body}</div>}
      </div>
    </article>
  );
}
