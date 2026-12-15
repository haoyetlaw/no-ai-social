-- "Typed by hand": the keystroke log behind a words post. The server replays it to check
-- it produces the post, and viewers can watch the words being written.
ALTER TABLE posts ADD COLUMN typed_live boolean NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN writing jsonb;

-- Descriptions people write for each photo or video, for screen readers and slow connections.
ALTER TABLE post_media ADD COLUMN alt text NOT NULL DEFAULT '';

-- Polls on words posts. Results show once you vote, once the poll closes, or to its author.
CREATE TABLE polls (
    post_id    uuid PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
    options    text[] NOT NULL,
    closes_at  timestamptz NOT NULL
);
CREATE TABLE poll_votes (
    post_id     uuid NOT NULL REFERENCES polls(post_id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    choice      smallint NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (post_id, user_id)
);

-- The daily prompt: one question a day, answered live (camera or typed by hand).
-- Days without a row use the built-in list.
CREATE TABLE daily_prompts (
    day      date PRIMARY KEY,
    text     text NOT NULL,
    set_by   uuid REFERENCES users(id) ON DELETE SET NULL
);
ALTER TABLE posts ADD COLUMN prompt_day date;
CREATE INDEX posts_prompt_day ON posts (prompt_day, created_at DESC) WHERE prompt_day IS NOT NULL;
CREATE UNIQUE INDEX posts_one_answer_a_day ON posts (author_id, prompt_day) WHERE prompt_day IS NOT NULL;
