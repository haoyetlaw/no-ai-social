SET synchronous_commit = off;
INSERT INTO users (id, username, display_name, email, password_hash, is_private, created_at)
SELECT gen_random_uuid(), 'user' || g, 'User ' || g, 'user' || g || '@example.test',
  NULL, (g % 10 = 0), now() - (g % 365) * interval '1 day'
FROM generate_series(1, 20000) g;
CREATE TEMP TABLE u AS SELECT id, row_number() OVER (ORDER BY username) AS n FROM users;
CREATE INDEX ON u(n);
INSERT INTO follows (follower_id, followee_id, status, created_at)
SELECT DISTINCT ON (a.id, b.id) a.id, b.id, 'accepted', now() - interval '10 days'
FROM u a CROSS JOIN LATERAL generate_series(1, 100) k
JOIN u b ON b.n = 1 + ((a.n * 7919 + k * k * 104729) % 20000)
WHERE a.id <> b.id ON CONFLICT DO NOTHING;
INSERT INTO posts (id, author_id, kind, caption, title, like_count, comment_count, repost_count, created_at, updated_at)
SELECT gen_random_uuid(), u.id,
  (ARRAY['photo','carousel','reel','text','video'])[1 + g % 5],
  'caption number ' || g || ' #tag' || (g % 500), CASE WHEN g % 5 = 4 THEN 'Video ' || g ELSE '' END,
  (random()*200)::int, (random()*30)::int, (random()*10)::int,
  now() - (random() * 180) * interval '1 day', now()
FROM generate_series(1, 400000) g JOIN u ON u.n = 1 + (g * 31 % 20000);
INSERT INTO post_hashtags (post_id, tag) SELECT id, 'tag' || (abs(hashtext(id::text)) % 500) FROM posts ON CONFLICT DO NOTHING;
CREATE TEMP TABLE p AS SELECT id, row_number() OVER () AS n FROM posts;
CREATE INDEX ON p(n);
INSERT INTO likes (user_id, post_id, created_at)
SELECT u.id, p.id, now() FROM generate_series(1, 2000000) g
JOIN u ON u.n = 1 + (g * 13 % 20000) JOIN p ON p.n = 1 + ((g::bigint * 7907) % 400000) ON CONFLICT DO NOTHING;
INSERT INTO reposts (user_id, post_id, created_at)
SELECT u.id, p.id, now() - (g % 1000) * interval '1 hour' FROM generate_series(1, 100000) g
JOIN u ON u.n = 1 + (g * 17 % 20000) JOIN p ON p.n = 1 + ((g::bigint * 6007) % 400000) ON CONFLICT DO NOTHING;
INSERT INTO comments (id, post_id, author_id, body, created_at)
SELECT gen_random_uuid(), p.id, u.id, 'comment ' || g, now() - (g % 5000) * interval '1 minute' FROM generate_series(1, 500000) g
JOIN u ON u.n = 1 + (g * 19 % 20000) JOIN p ON p.n = 1 + ((g::bigint * 4001) % 400000);
INSERT INTO notifications (id, user_id, actor_id, kind, post_id, created_at)
SELECT gen_random_uuid(), u.id, a.id, 'like', p.id, now() - (g % 9000) * interval '1 minute' FROM generate_series(1, 1000000) g
JOIN u ON u.n = 1 + (g % 20000) JOIN u a ON a.n = 1 + (g * 7 % 20000) JOIN p ON p.n = 1 + ((g::bigint * 3001) % 400000) ON CONFLICT DO NOTHING;
ANALYZE;
