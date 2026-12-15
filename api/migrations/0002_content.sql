-- Login sessions, so logging out and bans take effect at once.
CREATE TABLE sessions (
    id          UUID PRIMARY KEY,
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_agent  TEXT NOT NULL DEFAULT '',
    ip          TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at  TIMESTAMPTZ
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_last_seen ON sessions (last_seen);

-- Every processed upload. Posts, stories, comments and messages point at these,
-- so nobody can attach a file they didn't upload.
CREATE TABLE media (
    id           UUID PRIMARY KEY,
    owner_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    media_type   TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'audio')),
    url          TEXT NOT NULL,
    thumb_url    TEXT,
    width        INT,
    height       INT,
    duration_ms  INT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX media_owner ON media (owner_id);

CREATE TABLE posts (
    id                 UUID PRIMARY KEY,
    author_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind               TEXT NOT NULL CHECK (kind IN ('photo', 'carousel', 'reel', 'text')),
    caption            TEXT NOT NULL DEFAULT '',
    comments_disabled  BOOLEAN NOT NULL DEFAULT FALSE,
    like_count         INT NOT NULL DEFAULT 0,
    comment_count      INT NOT NULL DEFAULT 0,
    repost_count       INT NOT NULL DEFAULT 0,
    share_count        INT NOT NULL DEFAULT 0,
    status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX posts_author ON posts (author_id, created_at DESC, id DESC);
CREATE INDEX posts_recent ON posts (created_at DESC, id DESC) WHERE status = 'active';
CREATE INDEX posts_reels ON posts (created_at DESC) WHERE status = 'active' AND kind = 'reel';

CREATE TABLE post_media (
    post_id   UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    media_id  UUID NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    position  SMALLINT NOT NULL,
    PRIMARY KEY (post_id, position)
);

CREATE TABLE post_tags (
    post_id  UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (post_id, user_id)
);
CREATE INDEX post_tags_user ON post_tags (user_id);

CREATE TABLE post_hashtags (
    post_id  UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    tag      CITEXT NOT NULL,
    PRIMARY KEY (post_id, tag)
);
CREATE INDEX post_hashtags_tag ON post_hashtags (tag);

CREATE TABLE likes (
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id     UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, post_id)
);
CREATE INDEX likes_post ON likes (post_id);

CREATE TABLE saves (
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id     UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, post_id)
);

CREATE TABLE reposts (
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id     UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, post_id)
);
CREATE INDEX reposts_user ON reposts (user_id, created_at DESC);

CREATE TABLE comments (
    id               UUID PRIMARY KEY,
    post_id          UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    author_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id        UUID REFERENCES comments(id) ON DELETE CASCADE,
    body             TEXT NOT NULL DEFAULT '',
    attachment_type  TEXT CHECK (attachment_type IN ('gif', 'image', 'audio')),
    attachment_url   TEXT,
    media_id         UUID REFERENCES media(id) ON DELETE SET NULL,
    duration_ms      INT,
    like_count       INT NOT NULL DEFAULT 0,
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX comments_post ON comments (post_id, created_at);
CREATE INDEX comments_author ON comments (author_id, created_at DESC);

CREATE TABLE comment_likes (
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    comment_id  UUID NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, comment_id)
);

-- Stories stay in the table after 24 hours so highlights can keep them.
CREATE TABLE stories (
    id          UUID PRIMARY KEY,
    author_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    media_id    UUID NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    caption     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at  TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX stories_author ON stories (author_id, created_at DESC);
CREATE INDEX stories_live ON stories (expires_at);

CREATE TABLE story_views (
    story_id   UUID NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    viewer_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    viewed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (story_id, viewer_id)
);

CREATE TABLE highlights (
    id          UUID PRIMARY KEY,
    owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    cover_url   TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX highlights_owner ON highlights (owner_id, created_at);

CREATE TABLE highlight_items (
    highlight_id  UUID NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
    story_id      UUID NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (highlight_id, story_id)
);

-- Messaging
CREATE TABLE conversations (
    id               UUID PRIMARY KEY,
    is_group         BOOLEAN NOT NULL,
    title            TEXT NOT NULL DEFAULT '',
    -- For one-to-one chats: the two user ids in sorted order, so each pair has one chat.
    dm_key           TEXT UNIQUE,
    created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_message_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE conversation_members (
    conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role             TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    joined_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_read_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_members_user ON conversation_members (user_id);

CREATE TABLE messages (
    id               UUID PRIMARY KEY,
    conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id        UUID REFERENCES users(id) ON DELETE SET NULL,
    kind             TEXT NOT NULL CHECK (kind IN ('text', 'image', 'video', 'gif', 'sticker', 'voice', 'post', 'system')),
    body             TEXT NOT NULL DEFAULT '',
    attachment_url   TEXT,
    media_id         UUID REFERENCES media(id) ON DELETE SET NULL,
    duration_ms      INT,
    post_id          UUID REFERENCES posts(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at       TIMESTAMPTZ
);
CREATE INDEX messages_conversation ON messages (conversation_id, created_at DESC, id DESC);

-- Moderation
CREATE TABLE reports (
    id           UUID PRIMARY KEY,
    reporter_id  UUID REFERENCES users(id) ON DELETE SET NULL,
    target_type  TEXT NOT NULL CHECK (target_type IN ('post', 'comment', 'story', 'user', 'message')),
    target_id    UUID NOT NULL,
    reason       TEXT NOT NULL,
    details      TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
    resolved_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX reports_status ON reports (status, created_at DESC);
CREATE UNIQUE INDEX reports_once ON reports (reporter_id, target_type, target_id) WHERE status = 'open';

CREATE TABLE admin_actions (
    id           UUID PRIMARY KEY,
    admin_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    action       TEXT NOT NULL,
    target_type  TEXT NOT NULL,
    target_id    UUID NOT NULL,
    note         TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX admin_actions_recent ON admin_actions (created_at DESC);

-- Ads
CREATE TABLE ads (
    id           UUID PRIMARY KEY,
    advertiser   TEXT NOT NULL,
    headline     TEXT NOT NULL,
    body         TEXT NOT NULL DEFAULT '',
    media_url    TEXT,
    media_type   TEXT NOT NULL DEFAULT 'image' CHECK (media_type IN ('image', 'video')),
    cta_label    TEXT NOT NULL DEFAULT 'Learn more',
    cta_url      TEXT NOT NULL,
    surfaces     TEXT[] NOT NULL DEFAULT ARRAY['feed', 'reels'],
    active       BOOLEAN NOT NULL DEFAULT TRUE,
    impressions  BIGINT NOT NULL DEFAULT 0,
    clicks       BIGINT NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- True when `viewer` may see what `author` posts: their own, a public account,
-- or a private account they follow. A NULL viewer (logged out) sees public accounts only.
CREATE FUNCTION can_see(viewer UUID, author UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = author AND u.status = 'active'
          AND (u.id = viewer OR NOT u.is_private OR EXISTS (
                SELECT 1 FROM follows f
                WHERE f.follower_id = viewer AND f.followee_id = author AND f.status = 'accepted'))
    )
$$;
