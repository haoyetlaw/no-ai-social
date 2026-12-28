-- Blocking someone also takes the comments you two wrote under each other's posts out of sight.
-- Before, everyone but the two of you still saw them, and you couldn't delete them.
ALTER TABLE comments DROP CONSTRAINT comments_hidden_check;
-- 'blocked': its writer and the post's author have blocked one another. See `on_block` in routes/comments.rs.
ALTER TABLE comments ADD CONSTRAINT comments_hidden_check
    CHECK (hidden IN ('', 'words', 'author', 'parent', 'blocked'));

-- The same for everyone who is blocked already.
CREATE TEMP TABLE touched ON COMMIT DROP AS
    SELECT DISTINCT c.id, c.post_id FROM blocks b
    JOIN posts p ON p.author_id IN (b.blocker_id, b.blocked_id)
    JOIN comments c ON c.post_id = p.id AND c.author_id IN (b.blocker_id, b.blocked_id) AND c.author_id <> p.author_id
    WHERE c.hidden IN ('', 'parent');
UPDATE comments SET hidden = 'blocked', pinned_at = NULL WHERE id IN (SELECT id FROM touched);
UPDATE comments SET hidden = 'parent' WHERE hidden = '' AND parent_id IN (SELECT id FROM touched);
UPDATE posts p SET comment_count = (SELECT count(*) FROM comments WHERE post_id = p.id AND status = 'active' AND hidden = '')
    WHERE id IN (SELECT post_id FROM touched);

-- Unless the team changed the article.
UPDATE help_articles SET body = replace(body, 'finding you in search. They aren''t told.',
    'finding you in search. The comments you two wrote on each other''s posts are hidden from everyone, and come back if you unblock them. They aren''t told.')
    WHERE slug = 'block-or-mute-someone';
