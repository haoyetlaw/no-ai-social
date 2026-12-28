-- Safer for people under 18: strangers can't reach them, and posts for adults aren't shown to them.

-- Who can call this person in a chat they share.
ALTER TABLE users ADD COLUMN call_policy text NOT NULL DEFAULT 'everyone'
    CHECK (call_policy IN ('everyone', 'following', 'none'));

-- Not shown to under-18s or visitors. Marked by the author, or by a moderator (then the author can't undo it).
ALTER TABLE posts ADD COLUMN adults_only boolean NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN adults_only_by_team boolean NOT NULL DEFAULT false;

ALTER TABLE decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_kind_check
    CHECK (kind IN ('removal', 'adults_only', 'warning', 'suspension', 'ban'));

-- Whether someone may see posts for adults. Not visitors, nor accounts without a birthday.
-- Moderators have to see what they decide about.
CREATE FUNCTION sees_adult_posts(viewer uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM users WHERE id = viewer
        AND (role <> 'user' OR birth_date <= current_date - interval '18 years'))
$$;

-- Under-18s who joined before this get the same settings as new ones (see `protect` in
-- routes/birthday.rs). Whoever follows them or chats with them already still does.
UPDATE users SET is_private = true, show_in_suggestions = false, comment_policy = 'followers',
    dm_policy = CASE dm_policy WHEN 'everyone' THEN 'following' ELSE dm_policy END,
    tag_policy = CASE tag_policy WHEN 'everyone' THEN 'following' ELSE tag_policy END,
    mention_policy = CASE mention_policy WHEN 'everyone' THEN 'following' ELSE mention_policy END,
    call_policy = 'following'
WHERE birth_date > current_date - interval '18 years';
