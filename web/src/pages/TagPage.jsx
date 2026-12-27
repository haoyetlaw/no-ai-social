import { useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../lib/api";
import { usePaged, useOnScreen } from "../lib/hooks";
import { tr, trn } from "../lib/tr";
import { Grid } from "./Explore";
import LoadError from "../components/LoadError";
import { GridSkeleton } from "../components/Skeleton";

export default function TagPage() {
  const { tag } = useParams();
  const [total, setTotal] = useState(null);
  const feed = usePaged(async (cursor) => {
    const r = await api(`/tags/${encodeURIComponent(tag)}/posts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    setTotal(r.post_count);
    return { items: r.items, next: r.next_cursor };
  }, [tag]);
  const sentinel = useOnScreen(() => feed.hasMore && feed.more());
  return (
    <div className="page">
      <header className="tag-head">
        <span className="tag-icon big">#</span>
        <div><h1 className="tag-title">#{tag}</h1>{total !== null && <div className="muted">{trn(total, "{n} post", "{n} posts")}</div>}</div>
      </header>
      <Grid posts={feed.items} from={{ type: "tag", tag }} />
      {feed.loading && <GridSkeleton count={feed.items.length ? 3 : 9} />}
      {feed.error && <LoadError message={feed.error} onRetry={feed.retry} />}
      {!feed.loading && !feed.error && feed.items.length === 0 && <div className="card center muted">{tr("No posts with this tag yet.")}</div>}
      <div ref={sentinel} />
    </div>
  );
}
