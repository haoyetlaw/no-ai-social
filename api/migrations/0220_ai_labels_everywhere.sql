-- A video whose own file says nothing about AI, but whose cover picture was edited with it. The mark
-- goes when the video gets another cover.
ALTER TABLE media ADD COLUMN ai_label_from_cover boolean NOT NULL DEFAULT false;

-- Does nothing where an admin has rewritten this part.
UPDATE help_articles SET body = replace(body,
 'Human refuses those in posts, stories and comments.',
 'Human refuses those in posts, stories, comments, profile photos, stickers and video covers.')
WHERE slug = 'how-we-know';
