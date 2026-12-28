-- More say in what makes a device buzz.

-- Whose likes, comments, mentions and so on pop up on a device. All of them still reach the list.
ALTER TABLE users ADD COLUMN notify_from text NOT NULL DEFAULT 'everyone'
    CHECK (notify_from IN ('everyone', 'following'));

-- Quiet hours: nothing pops up between these minutes of the day, on the clock of this time zone.
ALTER TABLE users ADD COLUMN quiet_from smallint CHECK (quiet_from BETWEEN 0 AND 1439);
ALTER TABLE users ADD COLUMN quiet_to smallint CHECK (quiet_to BETWEEN 0 AND 1439);
ALTER TABLE users ADD COLUMN quiet_zone text;
ALTER TABLE users ADD CONSTRAINT quiet_whole
    CHECK (num_nulls(quiet_from, quiet_to, quiet_zone) IN (0, 3));

-- Whether this person wants no pop-ups right now: they paused them, or it's in their quiet hours.
CREATE FUNCTION is_quiet(u users) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT coalesce(u.notify_paused_until > now(), false) OR coalesce((
        SELECT CASE WHEN u.quiet_from <= u.quiet_to THEN m >= u.quiet_from AND m < u.quiet_to
                    ELSE m >= u.quiet_from OR m < u.quiet_to END
        FROM (SELECT extract(hour FROM t) * 60 + extract(minute FROM t) AS m
              FROM (SELECT now() AT TIME ZONE u.quiet_zone AS t) clock) day
        WHERE u.quiet_from IS NOT NULL), false)
$$;

-- "Turn off notifications for this post": one person's choice about one post.
CREATE TABLE post_alerts_off (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, post_id)
);
CREATE INDEX post_alerts_off_post ON post_alerts_off (post_id);
