-- Support tickets and the Help hub.

-- A conversation between one person and the support team. Signed-in people own their
-- tickets; people who can't sign in (lost access, suspended) write as guests with an email
-- address and read replies through a private link.
CREATE SEQUENCE support_ticket_number START 1001;
CREATE TABLE support_tickets (
    id                uuid PRIMARY KEY,
    -- The number people quote: "#1042".
    number            bigint NOT NULL UNIQUE DEFAULT nextval('support_ticket_number'),
    user_id           uuid REFERENCES users(id) ON DELETE CASCADE,
    guest_email       citext,
    guest_name        text NOT NULL DEFAULT '',
    -- sha256 of the private link's key, for guests only.
    guest_key_hash    text,
    subject           text NOT NULL,
    category          text NOT NULL CHECK (category IN (
                          'account', 'login', 'bug', 'safety', 'content', 'appeal', 'feedback', 'other')),
    -- open: waiting on the team; pending: waiting on the person; resolved: answered, the
    -- person can still reply to reopen it; closed: finished for good.
    status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'resolved', 'closed')),
    priority          text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    assignee_id       uuid REFERENCES users(id) ON DELETE SET NULL,
    -- What the person was looking at when they wrote, such as a page path. Helps with bugs.
    context           text NOT NULL DEFAULT '',
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    first_response_at timestamptz,
    resolved_at       timestamptz,
    -- The person's answer to "Did this solve it?" once resolved.
    helpful           boolean,
    CHECK ((user_id IS NOT NULL) <> (guest_email IS NOT NULL))
);
CREATE INDEX support_tickets_user ON support_tickets (user_id, updated_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX support_tickets_queue ON support_tickets (status, updated_at DESC);
CREATE INDEX support_tickets_assignee ON support_tickets (assignee_id, status) WHERE assignee_id IS NOT NULL;
CREATE INDEX support_tickets_subject_trgm ON support_tickets USING gin (subject gin_trgm_ops);

CREATE TABLE support_messages (
    id          uuid PRIMARY KEY,
    ticket_id   uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    -- NULL for guests and for people whose account is gone.
    author_id   uuid REFERENCES users(id) ON DELETE SET NULL,
    from_staff  boolean NOT NULL DEFAULT false,
    -- Notes the team leaves for each other. Never shown to the person.
    internal    boolean NOT NULL DEFAULT false,
    body        text NOT NULL,
    -- One screenshot or photo, uploaded through /media.
    media_id    uuid REFERENCES media(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_messages_ticket ON support_messages (ticket_id, created_at);
CREATE INDEX support_messages_media ON support_messages (media_id) WHERE media_id IS NOT NULL;

-- Answers the team reuses, so common questions get consistent replies quickly.
CREATE TABLE support_saved_replies (
    id          uuid PRIMARY KEY,
    title       text NOT NULL,
    body        text NOT NULL,
    created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Ticket notifications point at the ticket.
ALTER TABLE notifications ADD COLUMN ticket_id uuid REFERENCES support_tickets(id) ON DELETE CASCADE;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
    'like', 'comment', 'reply', 'comment_like', 'follow', 'follow_request',
    'follow_accept', 'mention', 'tag', 'repost', 'vouch', 'credit', 'credit_accept', 'met', 'quote',
    'support_reply', 'support_status'));

-- Help articles and FAQs. The body is plain text with a few marks: "## " headings,
-- "- " bullet lines, **bold** and [links](/path).
CREATE TABLE help_articles (
    id            uuid PRIMARY KEY,
    slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    title         text NOT NULL,
    summary       text NOT NULL DEFAULT '',
    body          text NOT NULL,
    category      text NOT NULL CHECK (category IN (
                      'getting-started', 'account', 'privacy', 'posting', 'messages', 'human', 'safety')),
    -- Shown in the FAQ list on the Help home, question as title and body as answer.
    is_faq        boolean NOT NULL DEFAULT false,
    position      int NOT NULL DEFAULT 0,
    published     boolean NOT NULL DEFAULT true,
    views         int NOT NULL DEFAULT 0,
    helpful_yes   int NOT NULL DEFAULT 0,
    helpful_no    int NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    search        tsvector GENERATED ALWAYS AS (
                      setweight(to_tsvector('english', title), 'A') ||
                      setweight(to_tsvector('english', summary), 'B') ||
                      setweight(to_tsvector('english', body), 'C')) STORED
);
CREATE INDEX help_articles_search ON help_articles USING gin (search);
CREATE INDEX help_articles_title_trgm ON help_articles USING gin (title gin_trgm_ops);

-- What people searched for, so the team can see which answers are missing.
CREATE TABLE help_searches (
    id          bigserial PRIMARY KEY,
    query       text NOT NULL,
    results     int NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX help_searches_created ON help_searches (created_at DESC);

INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'what-is-human', 'What is Human?',
 'A social network for things people made themselves, with no AI-generated posts.',
 E'Human is a place to share photos, videos, writing and voice notes that you made yourself.\n\n## What makes it different\n- No AI-generated images, video, text or voices.\n- A calm feed that tells you when you''re caught up.\n- Badges that show when real people vouch for each other.\n\nIf you think a post was made with AI, you can report it and the team will take a look.',
 'getting-started', true, 1),
(gen_random_uuid(), 'create-your-first-post', 'How do I make my first post?',
 'Tap Create, pick a photo, video or text, add a caption and share.',
 E'## On the web\n- Select **Create** in the menu.\n- Choose a photo, video, or write a text post.\n- Add a caption, tag people or add a poll if you like.\n- Select **Share**.\n\nYou can also save a post as a draft and finish it later from the Drafts tab on your profile.',
 'posting', true, 2),
(gen_random_uuid(), 'why-was-my-post-flagged-as-ai', 'Why was my post marked as possibly AI?',
 'People can flag posts they think were made with AI. You can dispute the flag.',
 E'When several people flag a post as AI-generated, a notice shows on it while the team reviews it.\n\n## What you can do\n- Open the post and select **Dispute**.\n- Explain how you made it. Process photos, drafts or a capture from the in-app camera help a lot.\n\nThe team checks every dispute and removes the notice if the post is yours.',
 'human', true, 3),
(gen_random_uuid(), 'reset-your-password', 'I forgot my password',
 'Use "Forgot password" on the sign-in page to get a reset link by email.',
 E'- On the sign-in page, select **Forgot password?**\n- Enter the email address on your account.\n- Open the email and follow the link within one hour.\n\nNo email? Check your spam folder. If your account has no email address or you no longer have access to it, [contact support](/support/new?category=login) and we''ll help you get back in.',
 'account', true, 4),
(gen_random_uuid(), 'make-your-account-private', 'How do I make my account private?',
 'Turn on Private account in Settings, then approve who can follow you.',
 E'Go to [Settings](/settings?s=privacy) and turn on **Private account**.\n\nWhen your account is private:\n- Only people you approve can see your posts and stories.\n- People who already follow you stay unless you remove them.\n- You can also choose who can message, tag or comment on your posts.',
 'privacy', true, 5),
(gen_random_uuid(), 'block-or-mute-someone', 'How do I block or mute someone?',
 'Open their profile, tap the menu and choose Mute or Block.',
 E'## Mute\nMuting hides someone''s posts and stories without telling them. You still follow each other.\n\n## Block\nBlocking stops them from seeing your profile, messaging you or finding you in search. They aren''t told.\n\nYou can see and undo both in [Settings](/settings?s=people).',
 'safety', true, 6),
(gen_random_uuid(), 'report-a-post-or-account', 'How do I report a post or an account?',
 'Use the menu on any post, comment, message or profile and choose Report.',
 E'Select the **...** menu on a post, comment, story, message or profile and choose **Report**. Pick the reason that fits best.\n\nReports are private: the person is never told who reported them. If someone is in danger, contact your local emergency services first.',
 'safety', false, 7),
(gen_random_uuid(), 'messages-basics', 'Sending messages and group chats',
 'Start a chat from Messages or from someone''s profile.',
 E'Open **Messages** and select the new message button, or select **Message** on a profile.\n\n- Add more people to make a group chat.\n- Hold or hover a message to react or reply.\n- You can choose who can message you in [Settings](/settings?s=privacy).',
 'messages', false, 8),
(gen_random_uuid(), 'get-the-vouched-badge', 'How do I get the vouched human badge?',
 'People who met you in person can vouch that you''re real.',
 E'The vouched badge shows that people already trusted on Human confirmed you''re a real person.\n\n- Meet someone in person and use **Met in person** with your meet code.\n- Ask people who know you to vouch from your profile.\n\nThe badge can''t be bought.',
 'human', false, 9),
(gen_random_uuid(), 'delete-your-account', 'How do I delete my account?',
 'Download your data first if you want it, then delete from Settings.',
 E'Go to [Settings](/settings?s=data). You can download a copy of your posts and messages first.\n\nDeleting your account removes your profile, posts, comments and messages. This can''t be undone.',
 'account', false, 10),
(gen_random_uuid(), 'account-suspended', 'My account was suspended',
 'If you think it was a mistake, send an appeal and the team will review it.',
 E'Accounts are suspended when they break the community rules, for example by posting AI-generated content repeatedly or harassing people.\n\nIf you think this was a mistake, [send an appeal](/support/new?category=appeal). Use the email address on your account so we can find it.',
 'account', false, 11);
