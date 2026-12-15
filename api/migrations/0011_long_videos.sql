-- Long-form videos (YouTube-style): any length up to an hour, with a title.
ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_kind_check;
ALTER TABLE posts ADD CONSTRAINT posts_kind_check CHECK (kind IN ('photo', 'carousel', 'reel', 'text', 'video'));
ALTER TABLE posts ADD COLUMN title text NOT NULL DEFAULT '';
CREATE INDEX posts_videos ON posts (created_at DESC) WHERE status = 'active' AND kind = 'video';
-- Simple text search over titles and captions.
CREATE INDEX posts_search_idx ON posts USING gin (to_tsvector('simple', title || ' ' || caption)) WHERE status = 'active';
