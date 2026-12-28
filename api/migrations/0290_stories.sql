-- Stories: for everyone or only for close friends, with a description, and with Undo after deleting.
ALTER TABLE stories
    ADD COLUMN close_friends boolean NOT NULL DEFAULT false,
    ADD COLUMN alt           text NOT NULL DEFAULT '',
    ADD COLUMN removed_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN removed_at    timestamptz;

-- Deleting an account looks these up.
CREATE INDEX stories_removed_by ON stories (removed_by) WHERE removed_by IS NOT NULL;

-- Whom someone picked to see their close friends stories. Only they can see who is on it.
CREATE TABLE close_friends (
    owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, friend_id),
    CHECK (owner_id <> friend_id)
);
CREATE INDEX close_friends_friend ON close_friends (friend_id);
