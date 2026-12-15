-- Speed-ups only: new indexes and two cached counters. Nothing is dropped or rewritten,
-- so this is safe to run on a live database (each index is built once, inside this migration).

-- Post search: "contains" matches on captions and titles (ILIKE '%word%') can use these
-- instead of reading every post.
CREATE INDEX IF NOT EXISTS posts_caption_trgm ON posts USING gin (caption gin_trgm_ops) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS posts_title_trgm ON posts USING gin (title gin_trgm_ops) WHERE status = 'active' AND title <> '';

-- Admin charts and moderation lists count or sort by "created in the last N days"
-- across all statuses; the existing posts indexes only cover active posts.
CREATE INDEX IF NOT EXISTS posts_created ON posts (created_at DESC);
CREATE INDEX IF NOT EXISTS users_created ON users (created_at);
CREATE INDEX IF NOT EXISTS likes_created ON likes (created_at);
CREATE INDEX IF NOT EXISTS comments_created ON comments (created_at);
CREATE INDEX IF NOT EXISTS follows_created ON follows (created_at);
CREATE INDEX IF NOT EXISTS messages_created ON messages (created_at);

-- Reply counts under each comment.
CREATE INDEX IF NOT EXISTS comments_parent ON comments (parent_id, created_at) WHERE parent_id IS NOT NULL;

-- Saved posts, newest first.
CREATE INDEX IF NOT EXISTS saves_user ON saves (user_id, created_at DESC);

-- Follower and following counts, kept on the user row so lists and suggestions
-- don't count the follows table again for every person they show.
ALTER TABLE users ADD COLUMN IF NOT EXISTS follower_count integer NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS following_count integer NOT NULL DEFAULT 0;

UPDATE users u SET follower_count = c.n
FROM (SELECT followee_id AS id, count(*) AS n FROM follows WHERE status = 'accepted' GROUP BY 1) c
WHERE c.id = u.id;
UPDATE users u SET following_count = c.n
FROM (SELECT follower_id AS id, count(*) AS n FROM follows WHERE status = 'accepted' GROUP BY 1) c
WHERE c.id = u.id;

CREATE OR REPLACE FUNCTION follows_count_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.status = 'accepted' THEN
        UPDATE users SET follower_count = greatest(follower_count - 1, 0) WHERE id = OLD.followee_id;
        UPDATE users SET following_count = greatest(following_count - 1, 0) WHERE id = OLD.follower_id;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.status = 'accepted' THEN
        UPDATE users SET follower_count = follower_count + 1 WHERE id = NEW.followee_id;
        UPDATE users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
    END IF;
    RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS follows_count ON follows;
CREATE TRIGGER follows_count AFTER INSERT OR DELETE OR UPDATE OF status, follower_id, followee_id ON follows
    FOR EACH ROW EXECUTE FUNCTION follows_count_trigger();

-- "Popular accounts" in suggestions.
CREATE INDEX IF NOT EXISTS users_popular ON users (follower_count DESC, created_at DESC)
    WHERE status = 'active' AND NOT is_private;
