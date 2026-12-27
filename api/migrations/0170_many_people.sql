-- Speed with many people. Indexes only: no data is changed or removed.

-- Home takes the newest few posts of each person you follow, straight from this index.
CREATE INDEX IF NOT EXISTS posts_author_home ON posts (author_id, created_at DESC, id DESC) INCLUDE (kind)
    WHERE status = 'active' AND NOT hidden_from_home;

-- The newest followers of someone with very many.
CREATE INDEX IF NOT EXISTS follows_newest ON follows (followee_id, created_at DESC) WHERE status = 'accepted';

-- Searching for people while only one or two letters are typed: names that start with them.
CREATE INDEX IF NOT EXISTS users_username_start ON users (lower(username::text) text_pattern_ops);
CREATE INDEX IF NOT EXISTS users_display_name_start ON users (lower(display_name) text_pattern_ops);

-- The newest unread notifications, for the number on the bell. Does all the old index did.
CREATE INDEX IF NOT EXISTS notifications_unread_newest ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;
DROP INDEX IF EXISTS notifications_unread_idx;
