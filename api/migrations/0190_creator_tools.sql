-- Tools for people who post often: posts that go out later, how posts are doing, and series.

-- A draft with a time goes out by itself then (posts.rs, publish_due). Empty for everything else.
ALTER TABLE posts ADD COLUMN publish_at timestamptz;
CREATE INDEX posts_to_publish ON posts (publish_at) WHERE status = 'draft' AND publish_at IS NOT NULL;

-- How many people saw a post on a day, and how many watched a video to its end. Only the counts
-- are kept: nothing here or anywhere else says who they were (see routes/numbers.rs).
CREATE TABLE post_views (
    post_id   uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    day       date NOT NULL,
    views     int NOT NULL DEFAULT 0,
    finished  int NOT NULL DEFAULT 0,
    PRIMARY KEY (post_id, day)
);

-- How many people saved a post.
CREATE INDEX IF NOT EXISTS saves_post ON saves (post_id);

-- Long videos that belong together, in the order to watch them. A video is in one series at most.
CREATE TABLE series (
    id           uuid PRIMARY KEY,
    author_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title        text NOT NULL,
    description  text NOT NULL DEFAULT '',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX series_author ON series (author_id, updated_at DESC);

CREATE TABLE series_posts (
    post_id    uuid PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
    series_id  uuid NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    position   int NOT NULL
);
CREATE INDEX series_posts_order ON series_posts (series_id, position);

INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position) VALUES
(gen_random_uuid(), 'schedule-a-post', 'Can I post something later?',
 'Yes. Pick a day and time when you create a post, and it goes out by itself.',
 E'## Schedule a new post\n- Select **Create** and make your post.\n- Open **When to post**, choose **Later** and pick a day and time.\n- Select **Schedule**.\n\nThe time is the one on your device. Until then only you can see the post.\n\n## Change your mind\nYour scheduled posts are on your profile, under **More**, then **Drafts**. Open one to change the time, publish it now, or keep it as a draft.\n\nStories can''t be scheduled.',
 'posting', false, 31),
(gen_random_uuid(), 'your-numbers', 'How do I see how my posts are doing?',
 'Your numbers shows views, likes, comments and new followers. Only you can see it.',
 E'Open your profile and select **Your numbers**. For one post, open its **More options** menu and select **See its numbers**.\n\n## What counts as a view\n- Someone who is logged in had the post on their screen for a second, or played the video for a few.\n- The same person counts once a day for each post. You don''t count.\n- **Watched to the end** is the share of people who saw a video and reached its end.\n\nDays start at midnight UTC, and new views take about a minute to show.\n\n## Who can see it\nOnly you. We count people without keeping a list of them, so nobody can see who viewed a post. That includes you and us.',
 'posting', false, 32),
(gen_random_uuid(), 'video-series', 'How do I put my videos in a series?',
 'Group long videos that belong together, in the order to watch them.',
 E'## Start a series\n- When you upload a video, open **Series** and pick one or name a new one.\n- For a video you already posted, open its **More options** menu and select **Add to a series**.\n\nA video can be in one series at a time. Shorts and photos can''t be in one.\n\n## Change it\nYour series are on your profile, under **More**, then **Series**. Open one to rename it, change the order, or take videos out. Deleting a series keeps its videos.\n\n## For viewers\nBeside a video in a series is the list of its parts, and the next part plays when one ends.',
 'posting', false, 33)
ON CONFLICT (slug) DO NOTHING;
