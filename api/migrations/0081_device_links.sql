-- Handing chat keys from one of your devices to another by scanning a code. Rows live for a few
-- minutes. The server passes sealed keys on and can't open them: what opens them is in the code.
CREATE TABLE device_links (
    id          uuid PRIMARY KEY,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Which device shows the code: the one that wants the keys, or the one that has them.
    side        text NOT NULL CHECK (side IN ('new', 'old')),
    -- The device that wants the keys.
    device_id   uuid REFERENCES e2ee_devices(id) ON DELETE CASCADE,
    -- When the old device shows the code, the new one answers with a public key to seal for.
    public_key  text,
    key_mac     text,
    sealed      text,
    sealed_mac  text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_links_user ON device_links (user_id);
