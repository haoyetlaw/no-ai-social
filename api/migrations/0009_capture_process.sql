-- "Shot on Human": photos taken with the in-app camera, proven by a one-time capture ticket.
ALTER TABLE media ADD COLUMN captured_live boolean NOT NULL DEFAULT false;

-- Process posts: the steps behind a piece of work (sketch, draft, final), in order.
CREATE TABLE post_process (
    post_id   uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    position  smallint NOT NULL,
    media_id  uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    note      text NOT NULL DEFAULT '',
    PRIMARY KEY (post_id, position)
);
