-- Gender (optional, private to the account) picked from a list.
ALTER TABLE users ADD COLUMN gender text NOT NULL DEFAULT ''
    CHECK (gender IN ('', 'female', 'male', 'nonbinary', 'other', 'prefer_not'));

-- Image stickers anyone can make from their own pictures and anyone can use.
CREATE TABLE stickers (
    id          uuid PRIMARY KEY,
    owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    media_id    uuid REFERENCES media(id) ON DELETE CASCADE,
    url         text NOT NULL,
    name        text NOT NULL DEFAULT '',
    use_count   integer NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stickers_owner_idx ON stickers (owner_id, created_at DESC);
CREATE INDEX stickers_popular_idx ON stickers (use_count DESC, created_at DESC);

-- Other people's stickers you kept in your own tray.
CREATE TABLE sticker_saves (
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sticker_id  uuid NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, sticker_id)
);

-- Every new account follows this account (admins can change it; empty turns it off).
INSERT INTO site_settings (key, value) VALUES ('auto_follow', 'lawhaoyet') ON CONFLICT (key) DO NOTHING;

-- And every account that exists today follows it too.
INSERT INTO follows (follower_id, followee_id, status)
SELECT u.id, t.id, 'accepted' FROM users u JOIN users t ON t.username = 'lawhaoyet'
WHERE u.id <> t.id
ON CONFLICT (follower_id, followee_id) DO UPDATE SET status = 'accepted';
