-- Anyone can flag a post as AI-made, but only flags from established members count towards
-- marking it disputed (see routes/human.rs). Decided when the flag is made. Flags that exist
-- already keep counting, so no post changes when this runs.
ALTER TABLE ai_flags ADD COLUMN counted boolean NOT NULL DEFAULT true;
ALTER TABLE ai_flags ALTER COLUMN counted SET DEFAULT false;
-- Someone's record as a flagger, and their flags when they're banned.
CREATE INDEX ai_flags_user_idx ON ai_flags (user_id);
