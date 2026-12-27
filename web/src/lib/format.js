export function timeAgo(iso) {
  const s = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  const w = Math.floor(d / 7);
  if (w < 52) return `${w}w`;
  return new Date(iso).toLocaleDateString();
}

export function count(n) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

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

const KIND = { text: "Words", photo: "Photo", carousel: "Photos", reel: "Short", video: "Video" };

/** A post in a few words, for a link that is only its picture: "Photo by ann: A hill at noon". */
export function describePost(p) {
  const words = p.title || p.caption || p.media?.[0]?.alt || "";
  return `${KIND[p.kind] || "Post"} by ${p.author.username}${words ? `: ${words.length > 100 ? `${words.slice(0, 100).trimEnd()}…` : words}` : ""}${p.pinned ? ", pinned" : ""}${p.draft ? ", draft" : ""}`;
}
