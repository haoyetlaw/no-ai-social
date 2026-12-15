-- Videos convert in the background. A media row exists from the moment the upload lands,
-- and can only be attached to a post, story, comment or message once it is ready.
ALTER TABLE media
    ADD COLUMN status text NOT NULL DEFAULT 'ready' CHECK (status IN ('processing', 'ready', 'failed')),
    ADD COLUMN job_id text,
    ADD COLUMN error  text NOT NULL DEFAULT '',
    ADD COLUMN size_bytes bigint,
    -- Smaller versions of long videos: [{"height": 720, "url": "..."}, ...], largest first.
    ADD COLUMN variants jsonb NOT NULL DEFAULT '[]';
CREATE INDEX media_processing ON media (created_at) WHERE status = 'processing';
