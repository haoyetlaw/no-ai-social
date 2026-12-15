-- Email verification, password reset and a record of the emails the app sends.

-- When the person proved they own their email address (clicked our link, or Google vouched
-- for it). NULL means unverified. Changing the email clears it.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

-- Google only hands out verified addresses, so accounts linked to Google count as verified.
UPDATE users SET email_verified_at = created_at WHERE google_sub IS NOT NULL AND email IS NOT NULL;

-- Every email the app sends (or, without an email provider, only logs), for the admin
-- dashboard and for support. Links in the body are one-time and short-lived.
CREATE TABLE email_outbox (
    id          uuid PRIMARY KEY,
    user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
    to_email    text NOT NULL,
    kind        text NOT NULL,           -- verify_email, password_reset, ...
    subject     text NOT NULL,
    body        text NOT NULL,
    -- queued: being sent; sent: the provider took it; logged: no provider (test mode);
    -- failed: the provider refused it (see error).
    status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'logged', 'failed')),
    error       text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now(),
    sent_at     timestamptz
);
CREATE INDEX email_outbox_created ON email_outbox (created_at DESC);
CREATE INDEX email_outbox_user ON email_outbox (user_id, created_at DESC);
