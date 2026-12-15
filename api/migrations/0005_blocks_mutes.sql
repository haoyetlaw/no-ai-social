-- Blocking cuts all contact both ways. Muting quietly hides someone's posts and stories.
CREATE TABLE blocks (
    blocker_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
);
CREATE INDEX blocks_blocked_idx ON blocks (blocked_id);

CREATE TABLE mutes (
    muter_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    muted_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (muter_id, muted_id),
    CHECK (muter_id <> muted_id)
);

-- True when either person has blocked the other.
CREATE FUNCTION is_blocked(a uuid, b uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM blocks
        WHERE (blocker_id = a AND blocked_id = b) OR (blocker_id = b AND blocked_id = a)
    )
$$;

CREATE OR REPLACE FUNCTION can_see(viewer uuid, author uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = author AND u.status = 'active'
          AND (u.id = viewer OR NOT u.is_private OR EXISTS (
                SELECT 1 FROM follows f
                WHERE f.follower_id = viewer AND f.followee_id = author AND f.status = 'accepted'))
    ) AND NOT is_blocked(viewer, author)
$$;
