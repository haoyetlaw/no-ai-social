-- Big files are sent in pieces, so an upload goes on where it stopped after the connection drops
-- or the app closes. The pieces are in storage; this is what has arrived so far.
CREATE TABLE uploads (
    id           uuid PRIMARY KEY,
    -- Empty once the account is deleted. The row stays until the pieces are deleted too.
    owner_id     uuid REFERENCES users(id) ON DELETE SET NULL,
    name         text NOT NULL,
    mime         text NOT NULL,
    size_bytes   bigint NOT NULL,
    -- Already encrypted, for an encrypted chat: it becomes a row in sealed_files, not in media.
    sealed       boolean NOT NULL DEFAULT false,
    -- Pieces that have arrived. They come in order, so this is also the next one to send.
    pieces       integer NOT NULL DEFAULT 0,
    -- Set while the pieces are being put together, so two requests don't both do it.
    joining_at   timestamptz,
    -- The media or sealed_files row it became.
    result_id    uuid,
    created_at   timestamptz NOT NULL DEFAULT now(),
    -- When the last piece arrived.
    touched_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX uploads_owner ON uploads (owner_id, touched_at);
CREATE INDEX uploads_touched ON uploads (touched_at);
