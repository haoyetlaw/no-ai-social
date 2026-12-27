-- Two people who followed each other at the same moment could each hold the other's row while
-- waiting for their own, and the database gave one of them an error. Both rows are now locked
-- first, always in the same order.
CREATE OR REPLACE FUNCTION follows_count_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM 1 FROM users WHERE id IN (OLD.follower_id, OLD.followee_id) ORDER BY id FOR NO KEY UPDATE;
    ELSIF TG_OP = 'INSERT' THEN
        PERFORM 1 FROM users WHERE id IN (NEW.follower_id, NEW.followee_id) ORDER BY id FOR NO KEY UPDATE;
    ELSE
        PERFORM 1 FROM users WHERE id IN (OLD.follower_id, OLD.followee_id, NEW.follower_id, NEW.followee_id)
            ORDER BY id FOR NO KEY UPDATE;
    END IF;
    IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.status = 'accepted' THEN
        UPDATE users SET follower_count = greatest(follower_count - 1, 0) WHERE id = OLD.followee_id;
        UPDATE users SET following_count = greatest(following_count - 1, 0) WHERE id = OLD.follower_id;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.status = 'accepted' THEN
        UPDATE users SET follower_count = follower_count + 1 WHERE id = NEW.followee_id;
        UPDATE users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
    END IF;
    RETURN NULL;
END
$$;
