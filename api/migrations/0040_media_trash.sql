-- Files whose rows are gone. Deleting an account, an unused upload, a sticker or an old
-- profile picture used to leave the file in storage, readable by anyone who had its address.
-- Housekeeping deletes these a day later, unless something still shows them.
CREATE TABLE media_trash (
    id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    url    text NOT NULL,
    due_at timestamptz NOT NULL DEFAULT now() + interval '1 day'
);
CREATE INDEX media_trash_due ON media_trash (due_at);

CREATE FUNCTION trash_media() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO media_trash (url)
    SELECT u FROM (
        SELECT OLD.url AS u
        UNION SELECT OLD.thumb_url
        UNION SELECT v->>'url' FROM jsonb_array_elements(COALESCE(OLD.variants, '[]'::jsonb)) v
    ) x WHERE u <> '';
    RETURN NULL;
END $$;
CREATE TRIGGER media_trash_deleted AFTER DELETE ON media FOR EACH ROW EXECUTE FUNCTION trash_media();

-- A video's new cover replaces the old one.
CREATE FUNCTION trash_cover() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO media_trash (url) VALUES (OLD.thumb_url);
    RETURN NULL;
END $$;
CREATE TRIGGER media_trash_cover AFTER UPDATE OF thumb_url ON media FOR EACH ROW
    WHEN (OLD.thumb_url <> '' AND OLD.thumb_url IS DISTINCT FROM NEW.thumb_url)
    EXECUTE FUNCTION trash_cover();

CREATE FUNCTION trash_avatar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO media_trash (url) VALUES (OLD.avatar_url);
    RETURN NULL;
END $$;
CREATE TRIGGER users_trash_avatar_changed AFTER UPDATE OF avatar_url ON users FOR EACH ROW
    WHEN (OLD.avatar_url <> '' AND OLD.avatar_url IS DISTINCT FROM NEW.avatar_url)
    EXECUTE FUNCTION trash_avatar();
CREATE TRIGGER users_trash_avatar_deleted AFTER DELETE ON users FOR EACH ROW
    WHEN (OLD.avatar_url <> '')
    EXECUTE FUNCTION trash_avatar();

CREATE FUNCTION trash_sticker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO media_trash (url) VALUES (OLD.url);
    RETURN NULL;
END $$;
CREATE TRIGGER stickers_trash_deleted AFTER DELETE ON stickers FOR EACH ROW EXECUTE FUNCTION trash_sticker();

-- Finds what still uses a file without reading every message.
CREATE INDEX messages_attachment ON messages (attachment_url) WHERE attachment_url IS NOT NULL;
CREATE INDEX comments_attachment ON comments (attachment_url) WHERE attachment_url IS NOT NULL;

-- Deleting accounts and uploads looks these up; without an index each delete reads the table.
CREATE INDEX IF NOT EXISTS messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS comments_media ON comments (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stories_media ON stories (media_id);
CREATE INDEX IF NOT EXISTS post_media_media ON post_media (media_id);
CREATE INDEX IF NOT EXISTS post_process_media ON post_process (media_id);
CREATE INDEX IF NOT EXISTS support_messages_media ON support_messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender_id) WHERE sender_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS reposts_post ON reposts (post_id);
CREATE INDEX IF NOT EXISTS comment_likes_comment ON comment_likes (comment_id);
CREATE INDEX IF NOT EXISTS notifications_actor ON notifications (actor_id);
CREATE INDEX IF NOT EXISTS notifications_post ON notifications (post_id) WHERE post_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_comment ON notifications (comment_id) WHERE comment_id IS NOT NULL;

-- Counters that drifted when accounts were deleted before now.
UPDATE posts p SET like_count = c.likes, repost_count = c.reposts, comment_count = c.comments
FROM (SELECT x.id,
             (SELECT count(*) FROM likes WHERE post_id = x.id) AS likes,
             (SELECT count(*) FROM reposts WHERE post_id = x.id) AS reposts,
             (SELECT count(*) FROM comments WHERE post_id = x.id AND status = 'active') AS comments
      FROM posts x) c
WHERE p.id = c.id AND (p.like_count, p.repost_count, p.comment_count) IS DISTINCT FROM (c.likes, c.reposts, c.comments);
UPDATE comments c SET like_count = x.likes
FROM (SELECT y.id, (SELECT count(*) FROM comment_likes WHERE comment_id = y.id) AS likes FROM comments y) x
WHERE c.id = x.id AND c.like_count <> x.likes;
