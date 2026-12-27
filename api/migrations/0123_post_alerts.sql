-- "Tell me when they post": a choice made person by person, off until you turn it on.
ALTER TABLE follows ADD COLUMN notify_posts boolean NOT NULL DEFAULT false;
CREATE INDEX follows_notify_posts ON follows (followee_id) WHERE notify_posts AND status = 'accepted';

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch', 'credit', 'credit_accept', 'met', 'quote',
    'support_reply', 'support_status', 'post'));
