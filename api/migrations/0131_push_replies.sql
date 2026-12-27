-- Phones whose app shows new messages by itself, so they can be answered from the notification.
-- They get messages as plain data. Older apps keep getting an ordinary notification.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS replies boolean NOT NULL DEFAULT false;
