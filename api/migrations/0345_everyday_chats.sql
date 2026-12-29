-- Small things people expect of a chat.

-- When its sender last changed it. The earlier words aren't kept.
ALTER TABLE messages ADD COLUMN edited_at timestamptz;
-- Passed on from another chat. Only for readable messages: an encrypted one says so inside.
ALTER TABLE messages ADD COLUMN forwarded boolean NOT NULL DEFAULT false;

-- Muted for a while; without a time it's until they turn it off.
ALTER TABLE conversation_members ADD COLUMN muted_until timestamptz;
-- "Mark as unread", to come back to it later.
ALTER TABLE conversation_members ADD COLUMN marked_unread boolean NOT NULL DEFAULT false;
-- "Delete chat": this person doesn't see what was sent before, and nobody else notices.
ALTER TABLE conversation_members ADD COLUMN cleared_at timestamptz;

CREATE FUNCTION is_muted(cm conversation_members) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT cm.muted AND coalesce(cm.muted_until > now(), true)
$$;
