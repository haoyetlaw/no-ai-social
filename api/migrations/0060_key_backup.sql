-- Encrypted backup of a person's chat keys, so a new phone or browser can open the messages
-- that were sealed for their earlier ones. The recovery code that opens it never reaches us.

-- One per person. `id` changes when they make a new code, which starts a new backup.
CREATE TABLE key_backups (
    id          uuid PRIMARY KEY,
    user_id     uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    -- X25519 public key made from the recovery code, base64. Devices seal their key to it.
    public_key  text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- One device's private key, sealed for the backup's key.
CREATE TABLE key_backup_entries (
    backup_id   uuid NOT NULL REFERENCES key_backups(id) ON DELETE CASCADE,
    device_id   uuid NOT NULL REFERENCES e2ee_devices(id) ON DELETE CASCADE,
    sealed      text NOT NULL,
    -- Proves the entry came from a device that had the recovery code, not from the server.
    mac         text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (backup_id, device_id)
);
CREATE INDEX key_backup_entries_device ON key_backup_entries (device_id);
