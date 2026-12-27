-- Some countries ask for a higher minimum age, so people say where they live too.
ALTER TABLE users ADD COLUMN country text CHECK (country ~ '^[A-Z]{2}$');

-- Videos and audio converted before 27 December 2026 may still say where they were recorded.
-- media_scrub.rs has the worker take that out of each file listed here, then drops its row.
CREATE TABLE media_scrub (
    url      text PRIMARY KEY,
    tried_at timestamptz
);
INSERT INTO media_scrub (url)
    SELECT url FROM (
        SELECT url FROM media
        UNION SELECT v->>'url' FROM media, jsonb_array_elements(variants) v
        UNION SELECT url FROM media_trash
    ) files
    WHERE url LIKE '%.mp4' OR url LIKE '%.m4a';
CREATE INDEX media_scrub_next ON media_scrub (tried_at NULLS FIRST);
