-- New accounts no longer get the weekly summary unless they ask for it, in the welcome steps
-- or in Settings. Existing accounts keep what they have.
ALTER TABLE users ALTER COLUMN email_digest SET DEFAULT 'off';
