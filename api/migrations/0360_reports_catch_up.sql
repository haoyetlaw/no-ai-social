-- Moderation catches up with newer features: series can be reported and taken down, and a report
-- keeps the words as they were when it was made, so changing them afterwards hides nothing.

ALTER TABLE reports DROP CONSTRAINT reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check
    CHECK (target_type IN ('post', 'comment', 'story', 'user', 'message', 'series'));
-- What the reported thing said when this person reported it. Empty for messages, which can't be
-- changed, and for reports from before this. Goes when the account it's about is deleted.
ALTER TABLE reports ADD COLUMN said text;

-- Taken down by a moderator. Its videos aren't. Authors delete theirs for good.
ALTER TABLE series ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed'));

-- The words of something people can report, as moderators read them: also what's only in a poll
-- or in the description for screen readers, where a story made of words has all of its words.
CREATE FUNCTION reported_words(kind text, id uuid) RETURNS text LANGUAGE sql STABLE AS $$
    SELECT CASE $1
        WHEN 'post' THEN (SELECT concat_ws(E'\n', NULLIF(p.title, ''), NULLIF(p.caption, ''),
                (SELECT string_agg('○ ' || o, E'\n' ORDER BY n) FROM polls q, unnest(q.options) WITH ORDINALITY AS x(o, n) WHERE q.post_id = p.id),
                (SELECT string_agg('[Description] ' || m.alt, E'\n' ORDER BY m.position) FROM post_media m WHERE m.post_id = p.id AND m.alt <> ''))
            FROM posts p WHERE p.id = $2)
        WHEN 'comment' THEN (SELECT c.body FROM comments c WHERE c.id = $2)
        WHEN 'story' THEN (SELECT concat_ws(E'\n', NULLIF(s.caption, ''), '[Description] ' || NULLIF(s.alt, '')) FROM stories s WHERE s.id = $2)
        WHEN 'series' THEN (SELECT concat_ws(E'\n', x.title, NULLIF(x.description, '')) FROM series x WHERE x.id = $2)
        WHEN 'user' THEN (SELECT concat_ws(' · ', u.username::text, NULLIF(u.display_name, ''), NULLIF(u.bio, '')) FROM users u WHERE u.id = $2)
    END
$$;

-- Every photo, video and sound of it, in order: [{type, url, thumb_url}]. NULL when there's none.
-- Of a private account or a close friends story, a report is the only place moderators see them.
CREATE FUNCTION reported_files(kind text, id uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT jsonb_agg(jsonb_build_object('type', f.type, 'url', f.url, 'thumb_url', f.thumb_url) ORDER BY f.n) FROM (
        SELECT pm.position::int AS n, m.media_type AS type, m.url, m.thumb_url
            FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE $1 = 'post' AND pm.post_id = $2
        UNION ALL SELECT 0, m.media_type, m.url, m.thumb_url
            FROM stories s JOIN media m ON m.id = s.media_id WHERE $1 = 'story' AND s.id = $2
        UNION ALL SELECT 0, CASE c.attachment_type WHEN 'audio' THEN 'audio' ELSE 'image' END, c.attachment_url, NULL
            FROM comments c WHERE $1 = 'comment' AND c.id = $2 AND c.attachment_url IS NOT NULL
        UNION ALL SELECT 0, CASE m.kind WHEN 'voice' THEN 'audio' WHEN 'video' THEN 'video' ELSE 'image' END,
                COALESCE(x.url, m.attachment_url), x.thumb_url
            FROM messages m LEFT JOIN media x ON x.id = m.media_id
            WHERE $1 = 'message' AND m.id = $2 AND NOT m.encrypted AND COALESCE(x.url, m.attachment_url) IS NOT NULL
    ) f
$$;

-- Appeals whose decision was taken back another way before anyone answered. They were still waiting.
UPDATE decisions SET outcome = 'reversed', answered_at = reversed_at
WHERE appealed_at IS NOT NULL AND outcome IS NULL AND reversed_at IS NOT NULL;
