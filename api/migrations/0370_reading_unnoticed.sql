-- When this person last read the chat, as the others see it, if that's not `last_read_at`: reading
-- a one-to-one chat while either of the two blocks the other doesn't show.
ALTER TABLE conversation_members ADD COLUMN shown_read_at timestamptz;
