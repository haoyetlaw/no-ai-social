-- Vouched humans: real people vouch for each other. Three vouches from vouched members earn the badge.
ALTER TABLE users
    ADD COLUMN vouched_at   timestamptz,
    ADD COLUMN vouch_source text CHECK (vouch_source IN ('admin', 'community'));

CREATE TABLE vouches (
    voucher_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vouchee_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note        text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (voucher_id, vouchee_id),
    CHECK (voucher_id <> vouchee_id)
);
CREATE INDEX vouches_vouchee_idx ON vouches (vouchee_id);

-- Community AI flags: members flag posts that look AI-made; enough flags mark a post disputed.
ALTER TABLE posts
    ADD COLUMN ai_status   text NOT NULL DEFAULT 'none' CHECK (ai_status IN ('none', 'disputed', 'cleared')),
    ADD COLUMN ai_response text NOT NULL DEFAULT '';
CREATE INDEX posts_disputed_idx ON posts (created_at DESC) WHERE ai_status = 'disputed';

CREATE TABLE ai_flags (
    post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reason      text NOT NULL CHECK (reason IN ('image', 'video', 'text', 'deepfake', 'other')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (post_id, user_id)
);

-- "X vouched for you" notifications, once per person.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch'));
DROP INDEX notifications_once_idx;
CREATE UNIQUE INDEX notifications_once_idx
    ON notifications (user_id, actor_id, kind, post_id, comment_id) NULLS NOT DISTINCT
    WHERE kind IN ('like', 'comment_like', 'follow', 'follow_request', 'follow_accept', 'repost', 'tag', 'vouch');
