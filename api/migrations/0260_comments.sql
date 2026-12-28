-- Better comments: answers to a reply, editing, one pinned comment, and hiding without deleting.

ALTER TABLE comments
    -- The reply this one answers. Replies are still one level deep, under `parent_id`.
    ADD COLUMN reply_to    uuid REFERENCES comments(id) ON DELETE SET NULL,
    ADD COLUMN edited_at   timestamptz,
    -- What it said at first. Only moderators see it, so rewriting a comment doesn't hide what was reported.
    ADD COLUMN first_body  text,
    -- Pinned by the post's author: first in the list.
    ADD COLUMN pinned_at   timestamptz,
    -- Only shown to who wrote it: '' (everyone sees it), 'words' (has one of the post author's
    -- hidden words), 'author' (the post's author hid it) or 'parent' (went along with the comment it answers).
    -- Hidden comments aren't in posts.comment_count.
    ADD COLUMN hidden      text NOT NULL DEFAULT '' CHECK (hidden IN ('', 'words', 'author', 'parent'));

CREATE INDEX comments_reply_to ON comments (reply_to) WHERE reply_to IS NOT NULL;
CREATE UNIQUE INDEX comments_pinned ON comments (post_id) WHERE pinned_at IS NOT NULL;
-- Most liked first.
CREATE INDEX comments_top ON comments (post_id, (-like_count), created_at, id) WHERE parent_id IS NULL AND status = 'active';

-- Words whose comments are hidden on this person's posts, in lower case.
ALTER TABLE users ADD COLUMN hidden_words text[] NOT NULL DEFAULT '{}';

INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'manage-comments', 'How do I manage comments on my posts?',
 'Pin, hide or delete comments, hide words, and answer everyone from one page.',
 E'Open **Comments** on your profile to see the newest comments on all your posts. **Not answered** shows the ones you haven''t replied to yet.\n\n## On one comment\nOpen **Comment options** beside it.\n- **Pin** keeps it first. Each post can have one pinned comment.\n- **Hide** takes it away for everyone except the person who wrote it. They aren''t told. You can show it again under **Hidden**.\n- **Delete** removes it and its replies.\n- **Delete and block** also stops that person from seeing or commenting on your posts.\n\n## Hide words\nIn [Settings](/settings?s=privacy&focus=words) you can list words and phrases. New comments with one of them are hidden by themselves, and you don''t get a notification. Find them under **Hidden**.\n\n## Decide who can comment\nIn [Settings](/settings?s=privacy&focus=comments) you can let only your followers comment. When you share a post you can also turn comments off, or slow them down so that each person can comment only once in a while.\n\n## Your own comments\nYou can edit a comment for 15 minutes. It then says **Edited**.',
 'safety', false, 20)
ON CONFLICT (slug) DO NOTHING;
