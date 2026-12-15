-- Better notifications: where each kind reaches you, a pause switch, an email summary,
-- and a "seen" mark so opening the list clears the badge without marking every item read.

-- Kinds that shouldn't pop up as a device notification. notify_off (0012) still turns a
-- kind off everywhere, including the list.
ALTER TABLE users ADD COLUMN notify_push_off text[] NOT NULL DEFAULT '{}';
-- Kinds left out of the email summary. Small, frequent kinds are left out by default.
ALTER TABLE users ADD COLUMN notify_email_off text[] NOT NULL
    DEFAULT '{like,comment_like,repost,follow_accept,credit_accept}';
-- How often to email a summary of unread notifications. Existing accounts start with it
-- off, so nobody gets an email they never asked for; new accounts get a weekly one.
ALTER TABLE users ADD COLUMN email_digest text NOT NULL DEFAULT 'off'
    CHECK (email_digest IN ('off', 'daily', 'weekly'));
ALTER TABLE users ALTER COLUMN email_digest SET DEFAULT 'weekly';
ALTER TABLE users ADD COLUMN email_digest_sent_at timestamptz;
-- "Pause all": no device notifications or emails until then. The list still fills up.
ALTER TABLE users ADD COLUMN notify_paused_until timestamptz;
-- When the person last opened their notifications. The badge counts what's newer.
ALTER TABLE users ADD COLUMN notifications_seen_at timestamptz;

-- More privacy choices.
-- Who can notify you by @mentioning you.
ALTER TABLE users ADD COLUMN mention_policy text NOT NULL DEFAULT 'everyone'
    CHECK (mention_policy IN ('everyone', 'following', 'none'));
-- Whether you're suggested to other people as someone to follow.
ALTER TABLE users ADD COLUMN show_in_suggestions boolean NOT NULL DEFAULT true;

-- The list filters by kind, and the summary looks for unread items per person.
CREATE INDEX notifications_user_kind_idx ON notifications (user_id, kind, created_at DESC);
CREATE INDEX users_digest_due_idx ON users (email_digest, email_digest_sent_at) WHERE email_digest <> 'off';
