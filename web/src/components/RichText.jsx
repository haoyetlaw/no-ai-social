import { Fragment } from "react";
import { Link } from "react-router-dom";
import { linksIn } from "../lib/links";

/** Text with #hashtags and @mentions turned into links. */
export default function RichText({ text }) {
  return linksIn(text).map((p, i) => {
    if (p.tag) return <Link key={i} to={`/tags/${encodeURIComponent(p.tag)}`}>{p.text}</Link>;
    if (p.name) return <Link key={i} to={`/${p.name}`}>{p.text}</Link>;
    return <Fragment key={i}>{p.text}</Fragment>;
  });
}
