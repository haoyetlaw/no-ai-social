import { Fragment } from "react";
import { Link } from "react-router-dom";

/**
 * Renders help articles and support replies. Plain text with a few marks:
 * "## " headings, "- " bullet lines, **bold** and [links](/path). Built from React
 * elements, never raw HTML, so nothing anyone types can run in the page.
 */
export default function HelpText({ text, className = "help-text", heading: Heading = "h2" }) {
  const blocks = [];
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) blocks.push({ t: "p", lines: para });
    para = [];
  };
  for (const raw of (text || "").split("\n")) {
    const line = raw.trimEnd();
    if (/^\s*[-•]\s+/.test(line)) {
      flush();
      if (!list) blocks.push((list = { t: "ul", items: [] }));
      list.items.push(line.replace(/^\s*[-•]\s+/, ""));
      continue;
    }
    list = null;
    if (line.startsWith("## ")) {
      flush();
      blocks.push({ t: "h", text: line.slice(3) });
    } else if (!line.trim()) {
      flush();
    } else {
      para.push(line);
    }
  }
  flush();
  return (
    <div className={className}>
      {blocks.map((b, i) =>
        b.t === "h" ? (
          <Heading key={i}>{inline(b.text)}</Heading>
        ) : b.t === "ul" ? (
          <ul key={i}>{b.items.map((it, j) => <li key={j}>{inline(it)}</li>)}</ul>
        ) : (
          <p key={i}>
            {b.lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l)}
              </Fragment>
            ))}
          </p>
        )
      )}
    </div>
  );
}

/** Only our own pages and http(s) links: never javascript: or data: URLs. */
function safeHref(href) {
  if (href.startsWith("/") && !href.startsWith("//")) return { internal: true, href };
  if (/^https?:\/\//i.test(href)) return { internal: false, href };
  return null;
}

function inline(text) {
  const out = [];
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<b key={k++}>{m[1]}</b>);
    else if (m[2]) {
      const h = safeHref(m[3]);
      if (!h) out.push(m[2]);
      else if (h.internal) out.push(<Link key={k++} to={h.href}>{m[2]}</Link>);
      else out.push(<a key={k++} href={h.href} target="_blank" rel="noopener noreferrer nofollow">{m[2]}</a>);
    } else if (m[4]) {
      out.push(<a key={k++} href={m[4]} target="_blank" rel="noopener noreferrer nofollow">{m[4]}</a>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The search snippet from the server marks matched words with «». */
export function Highlight({ text }) {
  const parts = (text || "").split(/«|»/);
  return parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : <Fragment key={i}>{p}</Fragment>));
}
