-- Per-person chat settings: pin a chat to the top of the list, or mute it so it
-- doesn't count toward the unread badge.
ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS pinned_at timestamptz;
ALTER TABLE conversation_members ADD COLUMN IF NOT EXISTS muted boolean NOT NULL DEFAULT false;
