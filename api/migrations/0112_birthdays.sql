-- People say when they were born, so the site can keep to its minimum age.
ALTER TABLE users
    -- Null for accounts made before this, or with Google or a phone number: the app asks them.
    ADD COLUMN birth_date    date,
    -- When someone under 18 said that a parent or guardian agreed.
    ADD COLUMN guardian_ok_at timestamptz,
    -- When an existing account turned out to be under the minimum age. It is locked, and deleted
    -- 30 days later unless the team corrects a mistyped birthday.
    ADD COLUMN too_young_at  timestamptz;

CREATE INDEX users_too_young ON users (too_young_at) WHERE too_young_at IS NOT NULL;
