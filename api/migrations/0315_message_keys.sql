-- The app gives each message a key of its own. The same one again is the same message, however much
-- later it's tried: once.rs only knows keys for two hours, and none while Redis is away.
ALTER TABLE messages ADD COLUMN request_key uuid;
CREATE UNIQUE INDEX messages_request_key ON messages (sender_id, request_key) WHERE request_key IS NOT NULL;

-- Until now only groups remembered that they had been encrypted. One-to-one chats do too, so that a
-- browser that's new to one asks before it sends anything readable there.
UPDATE conversations c SET e2ee_since = first.at
  FROM (SELECT conversation_id, min(created_at) AS at FROM messages WHERE encrypted GROUP BY conversation_id) first
 WHERE first.conversation_id = c.id AND c.e2ee_since IS NULL;
