import { Fragment, useContext } from "react";
import { Link } from "react-router-dom";
import { linksIn } from "../lib/links";
import { timesIn, VideoTimes } from "../lib/times";
import { tr } from "../lib/tr";

/** Under a video, a time like 1:05 jumps there. */
function Plain({ text }) {
  const video = useContext(VideoTimes);
  if (!video) return text;
  return timesIn(text, video.length).map((p, i) =>
    p.at === undefined ? <Fragment key={i}>{p.text}</Fragment> : (
      <button key={i} type="button" className="time-link" aria-label={tr("Go to {time} in the video", { time: p.text })} onClick={(e) => { e.stopPropagation(); video.go(p.at); }}>{p.text}</button>
    )
  );
}

/** Text with #hashtags and @mentions turned into links. */
export default function RichText({ text }) {
  return linksIn(text).map((p, i) => {
    if (p.tag) return <Link key={i} to={`/tags/${encodeURIComponent(p.tag)}`}>{p.text}</Link>;
    if (p.name) return <Link key={i} to={`/${p.name}`}>{p.text}</Link>;
    return <Plain key={i} text={p.text} />;
  });
}
