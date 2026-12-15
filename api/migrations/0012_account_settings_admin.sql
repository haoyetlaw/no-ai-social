-- More profile fields and privacy choices.
ALTER TABLE users ADD COLUMN website text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN pronouns text NOT NULL DEFAULT '';
-- Who can message you: everyone, people you follow, or nobody new.
ALTER TABLE users ADD COLUMN dm_policy text NOT NULL DEFAULT 'everyone' CHECK (dm_policy IN ('everyone', 'following', 'none'));
-- Who can comment on your posts.
ALTER TABLE users ADD COLUMN comment_policy text NOT NULL DEFAULT 'everyone' CHECK (comment_policy IN ('everyone', 'followers'));
-- Who can tag or credit you.
ALTER TABLE users ADD COLUMN tag_policy text NOT NULL DEFAULT 'everyone' CHECK (tag_policy IN ('everyone', 'following', 'none'));
ALTER TABLE users ADD COLUMN hide_like_counts boolean NOT NULL DEFAULT false;
-- Notification kinds this person turned off.
ALTER TABLE users ADD COLUMN notify_off text[] NOT NULL DEFAULT '{}';

-- Site-wide settings the admins control.
CREATE TABLE site_settings (
    key        text PRIMARY KEY,
    value      text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO site_settings (key, value) VALUES ('announcement', ''), ('signups_open', 'true');
