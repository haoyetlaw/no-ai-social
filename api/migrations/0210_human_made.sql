-- What a file said about AI when it was uploaded: "generated" by it, "edited" with it, or nothing.
ALTER TABLE media ADD COLUMN ai_label text NOT NULL DEFAULT '' CHECK (ai_label IN ('', 'edited', 'generated'));

-- People hear when members dispute a post of theirs, and when a moderator has checked it.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch', 'credit', 'credit_accept', 'met', 'quote',
    'support_reply', 'support_status', 'post', 'ai_disputed', 'ai_cleared'));
DROP INDEX notifications_once_idx;
CREATE UNIQUE INDEX notifications_once_idx
    ON notifications (user_id, actor_id, kind, post_id, comment_id) NULLS NOT DISTINCT
    WHERE kind IN ('like', 'comment_like', 'follow', 'follow_request', 'follow_accept', 'repost', 'tag', 'vouch', 'credit', 'credit_accept', 'met', 'ai_disputed', 'ai_cleared');

INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'how-we-know', 'How do I know a post was made by a person?',
 'What the marks on posts show, and what they can''t prove.',
 E'No app can prove for certain that a person made something. Human shows you what it knows, so you can judge for yourself. Open **More options** on any post and choose **What we know about this post**.\n\n## What the marks mean\n- **Shot on Human:** the photo came from the camera in the app, moments after it was taken. It can''t tell what the camera was pointed at, such as a picture on another screen.\n- **Typed by hand:** the words were typed in the app, with almost nothing pasted, and you can watch them being written. It can''t tell whether they were copied from somewhere else.\n- **How it was made:** sketches, drafts and takes that the person added. Nobody checks them, so look for yourself.\n- **Edited with AI:** the file itself says that an AI tool changed part of it.\n- **Vouched human:** at least 3 vouched members, or our team, say they know this is a real person. It''s about the person, not each post.\n- **Checked by a moderator:** someone on our team looked and found no sign of AI. They can be wrong.\n\n## Files that say AI made them\nMany AI tools write a label into their files. Human refuses those in posts, stories and comments. The label is easily lost, for example in a screenshot, so files without one can still be AI-made.\n\n## A post without marks\nMost posts have none. That doesn''t mean AI made them. If one looks AI-made to you, choose **Looks AI-made…** under **More options**.',
 'human', true, 2)
ON CONFLICT (slug) DO NOTHING;

-- These described buttons that aren't there. Only if an admin hasn't rewritten them.
UPDATE help_articles SET title = 'Why was my post marked as possibly AI?',
 summary = 'Several members think it may be AI-made. You can explain how you made it, and a moderator decides.',
 body = E'When enough established members flag a post as AI-made, it shows as **Disputed** until a moderator has checked it. You get a notification. One person can''t cause this alone, and flags from new accounts don''t count.\n\n## What you can do\n- Open the post and choose **Explain how you made it**. Everyone who sees the post can read your answer.\n- Say which camera, tools or steps you used, and offer drafts or originals if you have them.\n\n## What happens next\nA moderator looks at the post and your answer. If they find no sign of AI, the notice goes and the post can''t be flagged again. If they decide it''s AI-made, the post is removed and you can [appeal](/support/decisions).'
WHERE slug = 'why-was-my-post-flagged-as-ai' AND body = E'When several people flag a post as AI-generated, a notice shows on it while the team reviews it.\n\n## What you can do\n- Open the post and select **Dispute**.\n- Explain how you made it. Process photos, drafts or a capture from the in-app camera help a lot.\n\nThe team checks every dispute and removes the notice if the post is yours.';
UPDATE help_articles SET title = 'How do I get the vouched human badge?',
 summary = 'Three vouched members who know you can vouch that you''re a real person.',
 body = E'The **Vouched human** badge shows that people already trusted on Human say you''re a real person they know.\n\n- Follow each other, then ask them to open your profile and choose **Vouch for** you under **More options**. Only vouched members can vouch.\n- With 3 vouches, the badge appears. It goes away if vouches are withdrawn, or if a voucher is banned.\n\n**Met in person** is separate. It shows who you''ve swapped codes with, and doesn''t count as a vouch.\n\nThe badge can''t be bought.'
WHERE slug = 'get-the-vouched-badge' AND body = E'The vouched badge shows that people already trusted on Human confirmed you''re a real person.\n\n- Meet someone in person and use **Met in person** with your meet code.\n- Ask people who know you to vouch from your profile.\n\nThe badge can''t be bought.';
