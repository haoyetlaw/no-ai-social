/** Where a post is, or one comment on it. */
export const postPath = (id, comment) => `/p/${id}${comment ? `?c=${comment}` : ""}`;

/**
 * Which notifications on the device are about the page someone is looking at: a function that says so
 * for a notification's tag (made in api/src/routes/notifications.rs and push.rs), or null for none.
 */
export function alertsAbout(path) {
  const [, page, id] = path.match(/^\/(messages|p|support)\/([\w-]+)/) || [];
  if (page === "messages") return (tag) => tag === `chat-${id}` || tag === `call-${id}`;
  if (page) return (tag) => tag.startsWith("activity-") && tag.includes(id);
  return path === "/activity" ? (tag) => tag.startsWith("activity-") : null;
}

/**
 * The #hashtags and @mentions in a text. Has to find the same ones as the server (`hashtags` and
 * `mentions` in api/src/content.rs), or a link leads to a tag without the post, or to nobody.
 */
const FOUND = /#([\p{Alphabetic}\p{N}_]+)|@([A-Za-z0-9_.]+)/gu;
const IN_TAG = /[\p{Alphabetic}\p{N}_]/u;
const IN_NAME = /[A-Za-z0-9_.]/;
/** Chinese, Japanese, Thai and Lao don't put spaces between words, so a tag can follow right after one. */
const NO_SPACES = /[\u0E00-\u0EFF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{3FFFF}]/u;

/** [{ text }, { text: "#Kite", tag: "kite" }, { text: "@ann", name: "ann" }, …] */
export function linksIn(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(FOUND)) {
    const before = Array.from(text.slice(Math.max(0, m.index - 2), m.index)).pop() || "";
    if (m[1] ? IN_TAG.test(before) && !NO_SPACES.test(before) : IN_NAME.test(before)) continue;
    // A full stop after a name ends the sentence.
    const name = m[2]?.replace(/\.+$/, "");
    if (m[1] ? Array.from(m[1]).length > 50 : name.length < 3 || name.length > 30) continue;
    const end = m.index + 1 + (m[1] || name).length;
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push(m[1] ? { text: text.slice(m.index, end), tag: m[1].toLowerCase() } : { text: text.slice(m.index, end), name });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
