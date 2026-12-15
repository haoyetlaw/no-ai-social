-- Drafts are posts nobody else can see yet. Pinned posts sit at the top of a profile.
ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_status_check;
ALTER TABLE posts ADD CONSTRAINT posts_status_check CHECK (status IN ('active', 'removed', 'draft'));
ALTER TABLE posts ADD COLUMN pinned_at timestamptz;
CREATE INDEX posts_drafts_idx ON posts (author_id, updated_at DESC) WHERE status = 'draft';
CREATE INDEX posts_pinned_idx ON posts (author_id, pinned_at DESC) WHERE pinned_at IS NOT NULL;
