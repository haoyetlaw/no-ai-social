-- Activity notifications: someone liked, commented, followed, mentioned or tagged you.
CREATE TABLE notifications (
    id          uuid PRIMARY KEY,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN (
                    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
                    'follow_accept', 'mention', 'tag', 'repost')),
    post_id     uuid REFERENCES posts(id) ON DELETE CASCADE,
    comment_id  uuid REFERENCES comments(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    read_at     timestamptz
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;
-- One notification per person, action and target, so toggling a like doesn't spam.
CREATE UNIQUE INDEX notifications_once_idx
    ON notifications (user_id, actor_id, kind, post_id, comment_id) NULLS NOT DISTINCT
    WHERE kind IN ('like', 'comment_like', 'follow', 'follow_request', 'follow_accept', 'repost', 'tag');
