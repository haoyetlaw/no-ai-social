-- The newest posts with a tag, read straight from the index: post ids start with the time they
-- were made. Suggestions by interest look at a few hundred per tag instead of all of them.
CREATE INDEX IF NOT EXISTS post_hashtags_tag_recent ON post_hashtags (tag, post_id DESC);
-- The new index does everything this one did.
DROP INDEX IF EXISTS post_hashtags_tag;
