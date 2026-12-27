-- The language someone chose for Human, or '' to go by their device. `device_language` is what
-- that came to when they last opened the app, so emails and notifications match it.
ALTER TABLE users
    ADD COLUMN language text NOT NULL DEFAULT '',
    ADD COLUMN device_language text NOT NULL DEFAULT '';
