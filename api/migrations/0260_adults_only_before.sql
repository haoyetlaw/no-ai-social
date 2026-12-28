-- Whether the author had marked the post for adults before a moderator did. When the moderator's mark
-- is taken back after an appeal, the author's own stays.
ALTER TABLE posts ADD COLUMN adults_only_by_author boolean NOT NULL DEFAULT false;
