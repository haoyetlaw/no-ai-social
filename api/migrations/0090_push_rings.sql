-- Phones whose app rings by itself for calls. They get calls as plain data, so the app can show
-- a full-screen ring with Answer and Decline. Older apps keep getting an ordinary notification.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS rings boolean NOT NULL DEFAULT false;
