-- Phones that get push notifications from the Android app. A device belongs to the session
-- it signed in with, so signing out (or being signed out from Settings) stops its pushes.
CREATE TABLE IF NOT EXISTS push_devices (
    token       text PRIMARY KEY,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    platform    text NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios', 'web')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    last_seen   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices (user_id);
