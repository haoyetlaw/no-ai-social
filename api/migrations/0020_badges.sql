-- Badges shown beside names and on profiles.
--   creator: Verified creator. Creators, celebrities and public figures. Applied for, reviewed by an admin.
--   brand:   Verified brand. Companies and organizations. Applied for, reviewed by an admin.
--   vouched: Vouched human (migration 0008). Three vouched members vouch for you.
--   human:   Human. One click on "Verify I'm human" for now; vouched replaces it on display.
--   beta:    Beta. Every account created while the beta switch is on.

-- When the person clicked "Verify I'm human".
ALTER TABLE users ADD COLUMN human_verified_at timestamptz;
-- Verified creator or brand. One at a time: a person isn't a company.
ALTER TABLE users ADD COLUMN verified_kind text CHECK (verified_kind IN ('creator', 'brand'));
ALTER TABLE users ADD COLUMN verified_at timestamptz;
ALTER TABLE users ADD COLUMN beta_badge boolean NOT NULL DEFAULT false;

-- Requests for a Verified creator or Verified brand badge, reviewed by hand.
CREATE TABLE badge_requests (
    id           uuid PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind         text NOT NULL CHECK (kind IN ('creator', 'brand')),
    -- The real name of the person, or the company's registered name.
    legal_name   text NOT NULL,
    -- "Musician", "Athlete", "Clothing brand"...
    category     text NOT NULL DEFAULT '',
    -- Official website, other profiles, press coverage: where the admin can check it's them.
    links        text[] NOT NULL DEFAULT '{}',
    -- Anything else, such as how to confirm (an email from the company domain).
    note         text NOT NULL DEFAULT '',
    status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
    -- Why it was turned down, shown to the applicant.
    admin_note   text NOT NULL DEFAULT '',
    reviewed_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at  timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX badge_requests_one_open ON badge_requests (user_id) WHERE status = 'pending';
CREATE INDEX badge_requests_queue ON badge_requests (created_at) WHERE status = 'pending';
CREATE INDEX badge_requests_user ON badge_requests (user_id, created_at DESC);

-- The beta switch: while on, new accounts get the Beta badge and Beta badges show.
-- Off hides every Beta badge and stops giving it out; the per-account flag is kept.
INSERT INTO site_settings (key, value) VALUES ('beta_badge', 'true') ON CONFLICT (key) DO NOTHING;

CREATE FUNCTION give_beta_badge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.beta_badge := COALESCE((SELECT value = 'true' FROM site_settings WHERE key = 'beta_badge'), false);
    RETURN NEW;
END $$;
CREATE TRIGGER users_beta_badge BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION give_beta_badge();

-- The badges an account shows, in display order. Every query that returns a person uses this,
-- so a badge shows the same everywhere.
CREATE FUNCTION user_badges(u users) RETURNS text[] LANGUAGE sql STABLE AS $$
    SELECT array_remove(ARRAY[
        u.verified_kind,
        CASE WHEN u.vouched_at IS NOT NULL THEN 'vouched'
             WHEN u.human_verified_at IS NOT NULL THEN 'human' END,
        CASE WHEN u.beta_badge AND EXISTS (SELECT 1 FROM site_settings WHERE key = 'beta_badge' AND value = 'true')
             THEN 'beta' END
    ], NULL)
$$;
