-- Browsers, and the iPhone app made with "Add to Home Screen", that get push notifications.
-- Kept apart from push_devices, whose tokens go through Firebase. Like there, a browser belongs
-- to the session it signed in with, so signing out stops its pushes.
CREATE TABLE IF NOT EXISTS web_push (
    endpoint    text PRIMARY KEY CHECK (length(endpoint) <= 2000),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    p256dh      bytea NOT NULL,
    auth        bytea NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    last_seen   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_push_user_idx ON web_push (user_id);
CREATE INDEX IF NOT EXISTS web_push_session_idx ON web_push (session_id);

-- The key this server signs its pushes with, made on first start. Browsers only accept pushes
-- signed with the key they subscribed with, so it has to stay the same (and be in the backups).
CREATE TABLE IF NOT EXISTS web_push_key (
    only_one    boolean PRIMARY KEY DEFAULT true CHECK (only_one),
    pkcs8       bytea NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
