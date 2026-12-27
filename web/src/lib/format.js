import { count, locale, tr } from "./tr";

export function timeAgo(iso) {
  const s = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return tr("{n}s", { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return tr("{n}m", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return tr("{n}h", { n: h });
  const d = Math.floor(h / 24);
  if (d < 7) return tr("{n}d", { n: d });
  const w = Math.floor(d / 7);
  if (w < 52) return tr("{n}w", { n: w });
  return new Date(iso).toLocaleDateString(locale);
}

export { count };

/** Only for the admin pages, which are in English. Everything else uses trn(), which knows other languages. */
export const plural = (n, word) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

export function duration(ms) {
  const s = Math.round((ms || 0) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** What to call someone beside what they posted: their name, or their username if they gave none. */
export const nameOf = (u) => u.display_name || u.username;

const KIND = { text: tr("Words"), photo: tr("Photo"), carousel: tr("Photos"), reel: tr("Short"), video: tr("Video") };

/** A post in a few words, for a link that is only its picture: "Photo by ann: A hill at noon". */
export function describePost(p) {
  const words = p.title || p.caption || p.media?.[0]?.alt || "";
  return `${tr("{what} by {name}", { what: KIND[p.kind] || tr("Post"), name: p.author.username })}${words ? `: ${words.length > 100 ? `${words.slice(0, 100).trimEnd()}…` : words}` : ""}${p.pinned ? `, ${tr("pinned")}` : ""}${p.draft ? `, ${tr("draft")}` : ""}`;
}

/** "Tue 5 Jan, 18:00" */
export const whenText = (iso) => new Date(iso).toLocaleString(locale, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
