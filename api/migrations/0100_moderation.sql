-- Moderation tools: proof that a reported encrypted message is genuine, one place to see what
-- someone was reported for before, undo for unsent messages, and alerts for admin sign-ins.

-- What the reporter showed of a message, and how far it can be trusted:
--   verified  the message key they sent opens the exact bytes the sender's app gave the server
--   mismatch  the key they sent doesn't open them
--   unproven  no key came with it (older apps, or messages from before group encryption)
ALTER TABLE reports
    ADD COLUMN evidence  jsonb,
    ADD COLUMN proof     text CHECK (proof IN ('verified', 'mismatch', 'unproven')),
    -- The encrypted file a verified message carries. It is kept while the report needs it, even
    -- if the message is unsent (see routes/sealed.rs).
    ADD COLUMN sealed_url text,
    -- Whose content it is. Kept here so it is still known after the content is gone.
    ADD COLUMN owner_id  uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN note      text NOT NULL DEFAULT '';

UPDATE reports r SET owner_id = u.id FROM users u
WHERE u.id = CASE r.target_type
    WHEN 'post'    THEN (SELECT author_id FROM posts WHERE id = r.target_id)
    WHEN 'comment' THEN (SELECT author_id FROM comments WHERE id = r.target_id)
    WHEN 'story'   THEN (SELECT author_id FROM stories WHERE id = r.target_id)
    WHEN 'message' THEN (SELECT sender_id FROM messages WHERE id = r.target_id)
    ELSE r.target_id END;

CREATE INDEX reports_target ON reports (target_type, target_id);
CREATE INDEX reports_owner ON reports (owner_id, status) WHERE owner_id IS NOT NULL;
CREATE INDEX reports_sealed_url ON reports (sealed_url) WHERE sealed_url IS NOT NULL;

-- Until when the sender can bring an unsent message back. Its sealed copies are erased after
-- that. Moderators taking a message down leave this empty, so its sender can't undo that.
ALTER TABLE messages ADD COLUMN undo_until timestamptz;
CREATE INDEX messages_undo ON messages (undo_until) WHERE undo_until IS NOT NULL;

-- Browsers an admin has signed in from. Each holds a random token in a cookie; only its hash is
-- kept here. Signing in without a known one sends the admin an email.
CREATE TABLE known_devices (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    last_seen   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, token_hash)
);
