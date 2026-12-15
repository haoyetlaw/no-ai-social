-- Posts and reels are pinned separately (up to 3 of each). A reel can also be kept off
-- the home feed: it stays on the author's Reels tab and in Reels, but followers' home
-- feeds skip it.
ALTER TABLE posts ADD COLUMN hidden_from_home boolean NOT NULL DEFAULT false;
