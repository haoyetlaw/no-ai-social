-- End-to-end encrypted group chats and attachments, reports that carry evidence, and calls
-- that end by themselves when both sides disappear.

-- Set when a group's first encrypted message is sent. From then on the group stays encrypted,
-- even while a newly added person has no key yet.
ALTER TABLE conversations ADD COLUMN e2ee_since timestamptz;

-- The message itself, encrypted once with a random key. message_envelopes then hold that key
-- (and a hash of this ciphertext) sealed for each device, so big groups stay small.
ALTER TABLE messages ADD COLUMN sealed_nonce text;
ALTER TABLE messages ADD COLUMN sealed_body text;

-- Finds people who left a group but whose earlier encrypted messages must still open.
CREATE INDEX messages_encrypted_senders ON messages (conversation_id, sender_id) WHERE encrypted;

-- Photos, videos and voice messages encrypted in the browser. The server stores bytes it can't
-- read, so they are kept apart from `media` and can never go into a post or story.
-- A row without a message is an upload nobody sent, or one whose message was unsent.
CREATE TABLE sealed_files (
    id          uuid PRIMARY KEY,
    owner_id    uuid REFERENCES users(id) ON DELETE SET NULL,
    url         text NOT NULL,
    size_bytes  bigint NOT NULL,
    message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sealed_files_message ON sealed_files (message_id);
CREATE INDEX sealed_files_unused ON sealed_files (created_at) WHERE message_id IS NULL;

-- A readable copy of an encrypted attachment, given by the person who reports it.
ALTER TABLE reports ADD COLUMN media_id uuid REFERENCES media(id) ON DELETE SET NULL;
CREATE INDEX reports_media ON reports (media_id) WHERE media_id IS NOT NULL;

-- Each side of a call checks in while it lasts. Null for calls from older apps.
ALTER TABLE calls ADD COLUMN alive_at timestamptz;
