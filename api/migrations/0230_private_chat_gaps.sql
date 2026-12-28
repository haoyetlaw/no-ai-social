-- Reactions in encrypted chats are sealed too. The server keeps who reacted to which message,
-- and the emoji only in the envelopes below. Reactions from before keep their emoji here.
ALTER TABLE message_reactions ALTER COLUMN emoji DROP NOT NULL;
ALTER TABLE message_reactions ADD COLUMN sender_device uuid REFERENCES e2ee_devices(id) ON DELETE CASCADE;
-- The chat of a sealed reaction, to find people who left a group but whose reactions must still open.
ALTER TABLE message_reactions ADD COLUMN sealed_in uuid REFERENCES conversations(id) ON DELETE CASCADE;
CREATE INDEX message_reactions_sealed ON message_reactions (sealed_in, user_id) WHERE sealed_in IS NOT NULL;
ALTER TABLE message_reactions ADD CONSTRAINT message_reactions_readable_or_sealed
    CHECK ((emoji IS NULL) <> (sender_device IS NULL));

-- A reaction sealed for one device that may read it.
CREATE TABLE reaction_envelopes (
    message_id  uuid NOT NULL,
    user_id     uuid NOT NULL,
    device_id   uuid NOT NULL REFERENCES e2ee_devices(id) ON DELETE CASCADE,
    nonce       text NOT NULL,
    ciphertext  text NOT NULL,
    PRIMARY KEY (message_id, user_id, device_id),
    FOREIGN KEY (message_id, user_id) REFERENCES message_reactions (message_id, user_id) ON DELETE CASCADE
);
CREATE INDEX reaction_envelopes_device ON reaction_envelopes (device_id);
