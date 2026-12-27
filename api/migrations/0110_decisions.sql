-- Fair moderation: people are told what was decided about them and why, and can appeal once.
-- Adds warnings and temporary suspensions, moderators, and context for reported messages.

ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'moderator', 'admin'));

-- While this is in the future the account can read but not post, comment, write or follow.
-- Always the latest end of the suspensions in `decisions` that still stand.
ALTER TABLE users ADD COLUMN suspended_until timestamptz;

CREATE TABLE decisions (
    id           uuid PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Everything but 'removal' also takes down the content it's about, if there is any.
    kind         text NOT NULL CHECK (kind IN ('removal', 'warning', 'suspension', 'ban')),
    target_type  text,
    target_id    uuid,
    -- The content was visible until this decision and can be put back.
    restorable   boolean NOT NULL DEFAULT false,
    reason       text NOT NULL,
    -- What the moderator wrote to the person. Notes for the team are in admin_actions.
    message      text NOT NULL DEFAULT '',
    -- The start of what they posted, so they know what this is about.
    excerpt      text NOT NULL DEFAULT '',
    until        timestamptz,
    decided_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    seen_at      timestamptz,
    emailed_at   timestamptz,
    -- Taken back: by an appeal, or because a moderator changed their mind.
    reversed_at  timestamptz,
    appeal       text,
    appealed_at  timestamptz,
    outcome      text CHECK (outcome IN ('upheld', 'reversed')),
    answer       text NOT NULL DEFAULT '',
    answered_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    answered_at  timestamptz
);
CREATE INDEX decisions_user ON decisions (user_id, created_at DESC);
CREATE INDEX decisions_target ON decisions (target_type, target_id);
CREATE INDEX decisions_appeals ON decisions (appealed_at) WHERE appealed_at IS NOT NULL AND outcome IS NULL;
CREATE INDEX decisions_to_email ON decisions (created_at) WHERE emailed_at IS NULL;

-- People banned before this can appeal too. They aren't emailed about something this old.
INSERT INTO decisions (id, user_id, kind, reason, created_at, emailed_at)
SELECT gen_random_uuid(), id, 'ban', 'other', updated_at, now() FROM users WHERE status = 'banned';

-- The messages just before a reported one, if the reporter chose to include them:
-- [{from, at, kind, body, proven}].
ALTER TABLE reports ADD COLUMN context jsonb;
