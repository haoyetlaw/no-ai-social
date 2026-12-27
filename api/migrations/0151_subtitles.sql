-- Subtitles on videos, typed or uploaded by the person who posts. NULL means none.
-- A list of {"start": ms, "end": ms, "text": "..."}, in order.
ALTER TABLE post_media ADD COLUMN subtitles jsonb;

INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'subtitles', 'How do I add subtitles to a video?',
 'Type them while the video plays, or upload a subtitle file. For people who can''t hear it, and anyone watching without sound.',
 E'Subtitles are for people who are deaf or hard of hearing, and for everyone watching without sound. You write them yourself. Human never generates them.\n\n## When you post\n- Pick your video, open **Subtitles** and press **Add subtitles**.\n- Play the video and type what is said. Press **Enter** at the end of a line: it ends there, and the next one starts.\n- Or press **Upload a file** if you already have subtitles as an .srt or .vtt file.\n- Include sounds that matter, like [door slams] or [laughter].\n\n## On a video you already posted\nOpen the post, press **More options**, then **Edit**, then **Subtitles**.\n\n## When you watch\nSubtitles show whenever a video has them. Turn them off or on with the **CC** button, with **C** on a keyboard, or in [Settings, Accessibility](/settings?s=access).',
 'posting', false, 30)
ON CONFLICT (slug) DO NOTHING;
