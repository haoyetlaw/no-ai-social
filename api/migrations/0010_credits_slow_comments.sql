-- Credits: the people who made a post with its author, each with a role they accept.
CREATE TABLE post_credits (
    post_id    uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       text NOT NULL,
    position   smallint NOT NULL DEFAULT 0,
    accepted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (post_id, user_id)
);
CREATE INDEX post_credits_user_idx ON post_credits (user_id, created_at DESC) WHERE accepted_at IS NOT NULL;

-- Slow comments: each person can comment once per cooldown on this post.
ALTER TABLE posts ADD COLUMN comment_cooldown integer NOT NULL DEFAULT 0
    CHECK (comment_cooldown IN (0, 60, 300, 1800, 3600));

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch', 'credit', 'credit_accept'));
DROP INDEX notifications_once_idx;
CREATE UNIQUE INDEX notifications_once_idx
    ON notifications (user_id, actor_id, kind, post_id, comment_id) NULLS NOT DISTINCT
    WHERE kind IN ('like', 'comment_like', 'follow', 'follow_request', 'follow_accept', 'repost', 'tag', 'vouch', 'credit', 'credit_accept');
