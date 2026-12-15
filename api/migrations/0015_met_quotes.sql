-- "Met in person": two people who swapped a one-time code face to face. Stored once per pair.
CREATE TABLE meetings (
    user_a  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_b  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    met_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_a, user_b),
    CHECK (user_a < user_b)
);
CREATE INDEX meetings_b ON meetings (user_b);

-- Comments typed by hand (same check as words posts).
ALTER TABLE comments ADD COLUMN typed_live boolean NOT NULL DEFAULT false;

-- Quote posts: a post that comments on another. No foreign key, so a quote of a deleted
-- post still knows it quoted something and can say it's gone.
ALTER TABLE posts ADD COLUMN quote_of uuid;
CREATE INDEX posts_quote_of ON posts (quote_of) WHERE quote_of IS NOT NULL;

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch', 'credit', 'credit_accept', 'met', 'quote'));
DROP INDEX notifications_once_idx;
CREATE UNIQUE INDEX notifications_once_idx
    ON notifications (user_id, actor_id, kind, post_id, comment_id) NULLS NOT DISTINCT
    WHERE kind IN ('like', 'comment_like', 'follow', 'follow_request', 'follow_accept', 'repost', 'tag', 'vouch', 'credit', 'credit_accept', 'met');
