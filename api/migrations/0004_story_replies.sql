-- Replies and reactions to a story arrive as chat messages that point at the story.
ALTER TABLE messages ADD COLUMN story_id uuid REFERENCES stories(id) ON DELETE SET NULL;
