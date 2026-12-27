-- The second sign-in step for admins: a code from an authenticator app (TOTP, RFC 6238).
CREATE TABLE second_steps (
    user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- Shared with the authenticator app. The server needs it as it is to check codes.
    secret      bytea NOT NULL,
    -- The 30-second step of the last code used, so no code works twice.
    last_step   bigint NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- One-time codes for when the phone is gone. Only hashes are kept; a used one is deleted.
CREATE TABLE recovery_codes (
    user_id    uuid NOT NULL REFERENCES second_steps(user_id) ON DELETE CASCADE,
    code_hash  text NOT NULL,
    PRIMARY KEY (user_id, code_hash)
);
