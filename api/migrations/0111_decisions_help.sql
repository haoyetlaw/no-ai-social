-- Explains moderators' decisions and appeals in Help.
INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'removed-content-and-appeals', 'Why was my post removed, or my account suspended?',
 'See what was decided and why under Settings > Account status, and appeal if it was a mistake.',
 E'When a moderator removes something of yours, or warns, suspends or bans you, you can read the reason in [Account status](/support/decisions).\n\n## What each decision means\n- **Removed:** nobody can see the post, comment, story or message any more.\n- **Warning:** nothing else changes, but please read why.\n- **Suspended:** until the date shown you can sign in and read, but not post, comment, write or follow.\n- **Banned:** you can''t sign in. Logging in with your password shows the reason.\n\n## If it was a mistake\nChoose **Appeal this** next to the decision and say why. You can appeal each decision once, within 180 days. A person on our team reads it and answers in the same place. If you were right, we take the decision back. We can''t restore messages, because they are erased when they''re removed.',
 'safety', false, 8)
ON CONFLICT (slug) DO NOTHING;
