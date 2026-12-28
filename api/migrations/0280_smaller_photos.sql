-- Photos uploaded before 28 December 2026 only have their full size, or a smaller version that was
-- never noted down. media_small.rs has the worker make one for each photo listed here, newest
-- first, then drops its row. The photos themselves stay as they are.
CREATE TABLE media_small (
    media_id    uuid PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
    uploaded_at timestamptz NOT NULL,
    tried_at    timestamptz
);
-- 800 is IMAGE_SMALL_SIDE in the worker: a photo that isn't bigger has nothing to gain.
INSERT INTO media_small (media_id, uploaded_at)
    SELECT id, created_at FROM media
    WHERE media_type = 'image' AND variants = '[]' AND url LIKE '%/images/%.jpg'
      AND COALESCE(GREATEST(width, height), 801) > 800;
CREATE INDEX media_small_next ON media_small (tried_at NULLS FIRST, uploaded_at DESC);
