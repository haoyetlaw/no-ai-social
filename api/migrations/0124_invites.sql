-- One personal invite link each. Joining with it makes the two people follow each other.
CREATE TABLE invites (
    user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code       text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Who came in through whose link. Each person joins once.
CREATE TABLE invite_uses (
    user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    inviter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (user_id <> inviter_id)
);
CREATE INDEX invite_uses_inviter ON invite_uses (inviter_id);
