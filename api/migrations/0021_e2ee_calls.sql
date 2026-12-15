-- End-to-end encrypted direct messages, and 1:1 voice and video calls.

-- One public key per browser or app install. The private key never leaves that device.
CREATE TABLE e2ee_devices (
    id            uuid PRIMARY KEY,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- X25519 public key (libsodium crypto_box), base64.
    public_key    text NOT NULL,
    label         text NOT NULL DEFAULT '',
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_seen_at  timestamptz NOT NULL DEFAULT now(),
    revoked_at    timestamptz
);
CREATE INDEX e2ee_devices_user ON e2ee_devices (user_id, created_at);

-- An encrypted message keeps an empty body. Its text lives only in the envelopes below,
-- one per device that may read it, each sealed for that device's key.
ALTER TABLE messages ADD COLUMN encrypted boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN sender_device uuid REFERENCES e2ee_devices(id) ON DELETE SET NULL;

CREATE TABLE message_envelopes (
    message_id  uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    device_id   uuid NOT NULL REFERENCES e2ee_devices(id) ON DELETE CASCADE,
    nonce       text NOT NULL,
    ciphertext  text NOT NULL,
    PRIMARY KEY (message_id, device_id)
);
CREATE INDEX message_envelopes_device ON message_envelopes (device_id);

-- Calls show up in the chat as their own kind of message ("Missed video call").
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
    CHECK (kind IN ('text', 'image', 'video', 'gif', 'sticker', 'voice', 'post', 'system', 'call'));

CREATE TABLE calls (
    id               uuid PRIMARY KEY,
    conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    caller_id        uuid REFERENCES users(id) ON DELETE SET NULL,
    callee_id        uuid REFERENCES users(id) ON DELETE SET NULL,
    kind             text NOT NULL CHECK (kind IN ('audio', 'video')),
    status           text NOT NULL DEFAULT 'ringing'
                     CHECK (status IN ('ringing', 'active', 'ended', 'missed', 'declined', 'busy')),
    -- The browser tab on each side, so signaling reaches only the tab in the call.
    caller_client    text NOT NULL,
    callee_client    text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    answered_at      timestamptz,
    ended_at         timestamptz
);
CREATE INDEX calls_live ON calls (status) WHERE status IN ('ringing', 'active');
CREATE INDEX calls_conversation ON calls (conversation_id, created_at DESC);
