import { api } from "./api";
import { tr } from "./tr";

/**
 * Where a post was opened from decides what keeps scrolling below it:
 * a profile shows more of that person, then everyone; explore, search and
 * tags keep going with the same kind of list.
 */
const unwrap = (items) => items.map((i) => (i.type === "post" ? i.post : i)).filter((p) => p && p.id);

export function pagesFor(from) {
  const explore = {
    title: tr("More to explore"),
    fetch: async (offset) => {
      const t = from?.kind && from.type === "explore" ? `&type=${from.kind}&sort=${from.sort || "popular"}` : "";
      const r = await api(`/explore?offset=${offset || 0}${t}`);
      return { items: unwrap(r.items), next: r.next_offset ?? null };
    },
  };
  if (from?.type === "profile") {
    return [
      {
        title: tr("More from {name}", { name: from.username }),
        fetch: async (cursor) => {
          const r = await api(`/users/${from.username}/posts?tab=${from.tab || "posts"}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
          return { items: unwrap(r.items), next: r.next_cursor ?? null };
        },
      },
      explore,
    ];
  }
  if (from?.type === "tag") {
    return [
      {
        title: tr("More #{tag}", { tag: from.tag }),
        fetch: async (cursor) => {
          const r = await api(`/tags/${encodeURIComponent(from.tag)}/posts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
          return { items: unwrap(r.items), next: r.next_cursor ?? null };
        },
      },
      explore,
    ];
  }
  if (from?.type === "search") {
    return [
      {
        title: tr("More for “{q}”", { q: from.q }),
        fetch: async (offset) => {
          const r = await api(`/search/posts?q=${encodeURIComponent(from.q)}&type=${from.kind || "all"}&sort=${from.sort || "best"}&offset=${offset || 0}`);
          return { items: r.items, next: r.next_offset ?? null };
        },
      },
      explore,
    ];
  }
  if (from?.type === "home") {
    return [
      {
        title: tr("More from people you follow"),
        fetch: async (cursor) => {
          const r = await api(`/feed${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
          return { items: unwrap(r.items), next: r.next_cursor ?? null };
        },
      },
      explore,
    ];
  }
  return [explore];
}
