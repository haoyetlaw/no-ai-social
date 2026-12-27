-- Undo after deleting. Posts and comments were already kept as "removed"; this records who
-- removed them and when, so only that person can bring them back, and only for a moment.
-- Moderators taking something down leave removed_by empty, so its author can't undo that.
ALTER TABLE posts
    ADD COLUMN removed_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN removed_at   timestamptz,
    ADD COLUMN removed_from text;
ALTER TABLE comments
    ADD COLUMN removed_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN removed_at timestamptz;

-- Deleting an account looks these up.
CREATE INDEX posts_removed_by ON posts (removed_by) WHERE removed_by IS NOT NULL;
CREATE INDEX comments_removed_by ON comments (removed_by) WHERE removed_by IS NOT NULL;
