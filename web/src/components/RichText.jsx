import { Fragment } from "react";
import { Link } from "react-router-dom";

/** Text with #hashtags and @mentions turned into links. */
export default function RichText({ text }) {
  const parts = text.split(/([#@][\p{L}\p{N}_.]+)/u);
  return parts.map((p, i) => {
    if (p.startsWith("#") && p.length > 1) return <Link key={i} to={`/tags/${encodeURIComponent(p.slice(1).toLowerCase())}`}>{p}</Link>;
    if (p.startsWith("@") && p.length > 1) return <Link key={i} to={`/${p.slice(1).replace(/\.$/, "")}`}>{p}</Link>;
    return <Fragment key={i}>{p}</Fragment>;
  });
}
