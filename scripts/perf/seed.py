"""Fills an EMPTY test database with a large, lifelike network, to measure speed on.

    DATABASE_URL=postgres://social:social@localhost:5432/social python scripts/perf/seed.py [people]
    DATABASE_URL=... python scripts/perf/seed.py extras    # only the newer things, on a database filled by an older version

Start the API once first, so the tables exist. With the default 100,000 people it makes about
6 million follows, 1 million posts, 5 million likes, 4 million notifications, 3 million encrypted
messages and 8 million sealed keys. A few accounts and posts are far more popular than the rest,
as on a real network. Needs psql, and about 10 GB of disk.

It refuses to run on a database that already has accounts. Never point it at a real one.
"""

import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

DB = os.environ.get("DATABASE_URL", "postgres://social:social@localhost:5432/social")
ONLY_EXTRAS = sys.argv[1:] == ["extras"]
N = int(sys.argv[1]) if len(sys.argv) > 1 and not ONLY_EXTRAS else 100_000
POSTS, LIKES, COMMENTS = N * 10, N * 50, N * 15
NOTES, MESSAGES, GROUPS = N * 40, N * 30, N // 20

# No triggers or foreign key checks while loading: the data below is consistent by itself.
SETUP = """SET client_min_messages = warning; SET synchronous_commit = off; SET session_replication_role = replica;
SET work_mem = '256MB'; SET maintenance_work_mem = '512MB'; SET search_path = public, perf; SET jit = off;"""


def psql(sql, tuples=False):
    args = ["psql", DB, "-X", "-q", "-v", "ON_ERROR_STOP=1"] + (["-At"] if tuples else [])
    r = subprocess.run(args, input=SETUP + sql, text=True, capture_output=True)
    if r.returncode:
        sys.exit(r.stderr)
    return r.stdout.strip()


def together(jobs, quiet=False):
    """Runs the parts of a step at once: {name: sql}."""

    def one(job):
        t = time.time()
        psql(job[1])
        if not quiet or time.time() - t > 10:
            print(f"  {job[0]:28} {time.time() - t:5.0f} s", flush=True)

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(one, jobs.items()))


def extras():
    """What came with newer features: answers and likes on comments, series, views, close friends and highlights."""
    n = int(psql("SELECT count(*) FROM users", True))
    if psql("SELECT count(*) FROM (SELECT 1 FROM post_views LIMIT 1) x", True) != "0":
        sys.exit("The newer things are already there.")
    print("Newer things")
    psql(
        """
DROP SCHEMA IF EXISTS perf CASCADE; CREATE SCHEMA perf;
CREATE FUNCTION perf.uid(n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
CREATE TABLE perf.top AS SELECT row_number() OVER (ORDER BY created_at, id) AS n, id, post_id, created_at FROM comments WHERE parent_id IS NULL;
CREATE UNIQUE INDEX ON perf.top (n); ANALYZE perf.top;"""
    )
    top = int(psql("SELECT count(*) FROM perf.top", True))
    together(
        {
            "answers": f"""
CREATE TABLE perf.answer AS SELECT gen_random_uuid() AS id, t.post_id, uid(1 + floor(random() * {n})::int) AS author, t.id AS parent, t.created_at + random() * interval '2 days' AS at
  FROM (SELECT 1 + floor({top} * random() ^ 3)::bigint AS n FROM generate_series(1, {n * 5})) x JOIN perf.top t USING (n);
INSERT INTO comments (id, post_id, author_id, parent_id, body, created_at) SELECT id, post_id, author, parent, 'Thank you, that means a lot', least(at, now()) FROM perf.answer;
UPDATE posts p SET comment_count = comment_count + a.n FROM (SELECT post_id, count(*) AS n FROM perf.answer GROUP BY 1) a WHERE a.post_id = p.id;
INSERT INTO comment_likes (user_id, comment_id)
  SELECT DISTINCT uid(1 + floor(random() * {n})::int), t.id FROM (SELECT 1 + floor({top} * random() ^ 3)::bigint AS n FROM generate_series(1, {n * 20})) x JOIN perf.top t USING (n);
UPDATE comments c SET like_count = l.n FROM (SELECT comment_id, count(*) AS n FROM comment_likes GROUP BY 1) l WHERE l.comment_id = c.id;
UPDATE comments SET hidden = 'words' WHERE parent_id IS NULL AND like_count = 0 AND random() < 0.01;""",
            "series": """
INSERT INTO series (id, author_id, title, description, updated_at)
  SELECT gen_random_uuid(), author_id, (array_agg(title ORDER BY created_at DESC))[1], 'All the parts, in order', max(created_at) FROM posts WHERE kind = 'video' GROUP BY author_id HAVING count(*) > 2;
INSERT INTO series_posts (post_id, series_id, position)
  SELECT * FROM (SELECT p.id, s.id, row_number() OVER (PARTITION BY s.id ORDER BY p.created_at) AS n FROM series s JOIN posts p ON p.author_id = s.author_id AND p.kind = 'video') x WHERE n <= 200;""",
            "views": """
INSERT INTO post_views (post_id, day, views, finished)
  SELECT p.id, d::date, 1 + (random() * 50)::int, (random() * 1)::int FROM posts p,
    generate_series(greatest(p.created_at, now() - interval '100 days'), least(p.created_at + (3 + p.like_count % 30) * interval '1 day', now()), interval '1 day') d;""",
            "close friends": f"""
INSERT INTO close_friends (owner_id, friend_id)
  SELECT followee_id, follower_id FROM follows WHERE status = 'accepted' AND random() < 0.05;
UPDATE stories SET close_friends = true WHERE random() < 0.15;
INSERT INTO highlights (id, owner_id, title) SELECT uid(author * 10 + k), uid(author), 'Highlight ' || k FROM generate_series(1, {n}, 2) author, generate_series(1, 5) k;
INSERT INTO highlight_items (highlight_id, story_id) SELECT DISTINCT h.id, s.id FROM highlights h JOIN stories s ON s.author_id = h.owner_id WHERE random() < 0.4;""",
        }
    )
    psql("DROP SCHEMA perf CASCADE")
    psql("VACUUM (ANALYZE)")


if ONLY_EXTRAS:
    extras()
    sys.exit()
if psql("SELECT count(*) FROM (SELECT 1 FROM users LIMIT 1) x", True) != "0":
    sys.exit("This database already has accounts. Use an empty one.")

started = time.time()
first = "ana ben chloe dan ella farid grace hana ivan jude kira leo maya nico olga pablo quinn rosa sam tara uma victor wen xenia yusuf zoe aisha bruno carla diego".split()
last = "adams bauer chen diaz evans fischer garcia haddad ito jensen khan lopez murphy nguyen okafor park quist rossi silva tan ueda vega wong xu young zhang berg costa dahl engel".split()
syllables = "ba be bi bo ka ke ki ko la le li lo ma me mi mo na ne ni no ra re ri ro sa se si so ta te ti to".split()
common = "morning coffee light walk home garden city photo today sunset beach dinner friends music work little first love rain summer".split()

print(f"{N:,} people")
psql(
    f"""
DROP SCHEMA IF EXISTS perf CASCADE; CREATE SCHEMA perf;
CREATE TABLE perf.base AS SELECT now() AS at;
-- The same number always gives the same id, so parts can load side by side. Like the API's own
-- ids, those of posts and messages start with the time.
CREATE FUNCTION perf.uid(n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-7000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
CREATE FUNCTION perf.tid(at timestamptz, n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS
  $$ SELECT (lpad(to_hex((extract(epoch FROM at) * 1000)::bigint), 12, '0') || '70008000' || lpad(to_hex(n), 12, '0'))::uuid $$;
-- Something popular far more often than something obscure.
CREATE FUNCTION perf.skewed(n bigint, power float8) RETURNS bigint LANGUAGE sql VOLATILE AS
  $$ SELECT 1 + floor(n * random() ^ power)::bigint $$;
-- A year of posts, more of them recently.
CREATE TABLE perf.post AS
  SELECT n, at, tid(at, n) AS id, 1 + ((skewed({N}, 1.5) * 7) % {N}) AS author,
         (ARRAY['photo','photo','photo','carousel','reel','reel','text','text','video'])[1 + floor(random() * 9)::int] AS kind
  FROM (SELECT g AS n, (SELECT at FROM base) - interval '365 days' * (1 - g / {POSTS + 1}.0) ^ 1.5 AS at
        FROM generate_series(1, {POSTS}) g) x;
CREATE UNIQUE INDEX ON perf.post (n);
CREATE TABLE perf.words AS SELECT g AS n, CASE WHEN g <= 20 THEN ('{{{",".join(common)}}}'::text[])[g] ELSE
    (SELECT string_agg(('{{{",".join(syllables)}}}'::text[])[1 + abs(hashint4(g * 10 + k)) % {len(syllables)}], '') FROM generate_series(1, 2 + g % 3) k) END AS w
  FROM generate_series(1, 5000) g;
CREATE TABLE perf.phrase AS SELECT s.n, string_agg(w.w, ' ') AS t FROM
    (SELECT g AS n, skewed(5000, 3) AS w FROM generate_series(1, 20000) g, generate_series(1, 5)) s JOIN words w ON w.n = s.w GROUP BY s.n;
-- Chats: three started by each person, 150 more by each of the 200 busiest, and groups of 8.
CREATE TABLE perf.chat AS
  SELECT row_number() OVER () AS n, m AS members, array_length(m, 1) > 2 AS is_group FROM (
    SELECT ARRAY[a, 1 + (a + k * 37) % {N}] AS m FROM generate_series(1, {N}) a, generate_series(1, 3) k
    UNION ALL SELECT ARRAY[a, 1 + (a * 200 + k * 101 + 5000) % {N}] FROM generate_series(1, 200) a, generate_series(1, 150) k
    UNION ALL SELECT (SELECT array_agg(1 + (g * 13 + k * 977) % {N}) FROM generate_series(1, 8) k) FROM generate_series(1, {GROUPS}) g) x
  WHERE m[1] <> m[2] GROUP BY m;
DELETE FROM perf.chat WHERE NOT is_group AND members[1] > members[2] AND EXISTS (SELECT 1 FROM perf.chat o WHERE o.members = ARRAY[chat.members[2], chat.members[1]]);
CREATE TEMP TABLE kept AS SELECT row_number() OVER () AS n, members, is_group FROM perf.chat;
TRUNCATE perf.chat; INSERT INTO perf.chat SELECT * FROM kept;
CREATE UNIQUE INDEX ON perf.chat (n);
ANALYZE perf.post, perf.words, perf.phrase, perf.chat;
CREATE TABLE perf.indexes AS SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexdef NOT LIKE 'CREATE UNIQUE%'
  AND tablename IN ('users','follows','posts','likes','comments','media','post_media','notifications','messages','message_envelopes','post_hashtags','conversation_members','reposts','saves','stories');
"""
)
chats = int(psql("SELECT count(*) FROM perf.chat", True))
# Indexes are built at the end, all at once, which is much quicker than row by row.
psql("SELECT 1;" + psql("SELECT string_agg(format('DROP INDEX public.%I;', indexname), '') FROM perf.indexes", True))

note_kinds = "ARRAY['like','like','like','like','like','like','comment','comment','reply','mention','follow','repost']"
print("Loading")
together(
    {
        "messages": f"""
CREATE TABLE perf.msg AS SELECT tid(x.at, x.g) AS id, x.at, x.c, x.pick, c.members, c.is_group FROM (
    SELECT g, 1 + ((skewed({chats}, 1.6) * 7919) % {chats}) AS c, random() AS pick,
           (SELECT at FROM base) - interval '365 days' * (1 - g / {MESSAGES + 1}.0) ^ 1.5 AS at
    FROM generate_series(1, {MESSAGES}) g) x JOIN chat c ON c.n = x.c;
INSERT INTO messages (id, conversation_id, sender_id, kind, created_at, encrypted, sender_device, sealed_nonce, sealed_body)
  SELECT id, uid(c), uid(members[s]), 'text', at, true, uid(members[s]), 'bm9uY2Vub25jZW5vbmNlbm9uY2U=', repeat(md5(id::text), 3)
  FROM (SELECT *, 1 + floor(pick * array_length(members, 1))::int AS s FROM msg) x ORDER BY at;""",
        "follows": f"""
INSERT INTO follows (follower_id, followee_id, status, created_at, notify_posts)
  SELECT uid(a), uid(b), CASE WHEN b % 10 = 0 AND r < 0.05 THEN 'pending' ELSE 'accepted' END, (SELECT at FROM base) - r * interval '300 days', r < 0.03
  FROM (SELECT DISTINCT ON (a, b) a, b, random() AS r FROM (
          SELECT a, skewed({N}, 2) AS b FROM generate_series(1, {N}) a, LATERAL generate_series(1, least(3000, 8 + (45 * (-ln(1 - random())) ^ 1.5)::int + 0 * a))) x
        WHERE a <> b) y;""",
        "likes": f"""
INSERT INTO likes (user_id, post_id, created_at)
  SELECT uid(u), p.id, least((SELECT at FROM base), p.at + r * interval '3 days') FROM (
    SELECT DISTINCT ON (u, n) u, n, random() AS r FROM (
      SELECT 1 + floor(random() * {N})::int AS u, 1 + ((skewed({POSTS}, 3) * 7919) % {POSTS}) AS n FROM generate_series(1, {LIKES})) x) y
  JOIN post p USING (n);""",
        "comments": f"""
INSERT INTO comments (id, post_id, author_id, body, created_at)
  SELECT tid(at, g), post, uid(1 + floor(random() * {N})::int), f.t, at FROM (
    SELECT g, p.id AS post, least((SELECT at FROM base), p.at + random() * interval '3 days') AS at FROM (
      SELECT g, 1 + ((skewed({POSTS}, 3) * 7919) % {POSTS}) AS n FROM generate_series(1, {COMMENTS}) g) x JOIN post p USING (n)) y
  JOIN phrase f ON f.n = 1 + g % 20000;
INSERT INTO reposts (user_id, post_id, created_at)
  SELECT DISTINCT ON (u, p.id) uid(u), p.id, least((SELECT at FROM base), p.at + random() * interval '5 days') FROM (
    SELECT 1 + floor(random() * {N})::int AS u, 1 + ((skewed({POSTS}, 3) * 7919) % {POSTS}) AS n FROM generate_series(1, {N * 3})) x JOIN post p USING (n);
INSERT INTO saves (user_id, post_id, created_at)
  SELECT DISTINCT ON (u, p.id) uid(u), p.id, least((SELECT at FROM base), p.at + random() * interval '5 days') FROM (
    SELECT 1 + floor(random() * {N})::int AS u, 1 + floor(random() * {POSTS})::int AS n FROM generate_series(1, {N * 5})) x JOIN post p USING (n);""",
        "notifications": f"""
INSERT INTO notifications (id, user_id, actor_id, kind, post_id, created_at, read_at)
  SELECT tid(x.at, g), uid(u), uid(a), k, CASE WHEN k <> 'follow' THEN p.id END, x.at, CASE WHEN g % 5 < 3 THEN x.at + interval '1 hour' END FROM (
    SELECT g, skewed({N}, 2) AS u, 1 + floor(random() * {N})::int AS a, ({note_kinds})[1 + floor(random() * 12)::int] AS k,
           (SELECT at FROM base) - interval '365 days' * (1 - g / {NOTES + 1}.0) ^ 1.5 AS at, 1 + floor(random() * {POSTS})::int AS n
    FROM generate_series(1, {NOTES}) g) x JOIN post p USING (n) WHERE u <> a ON CONFLICT DO NOTHING;""",
        "pictures": f"""
INSERT INTO media (id, owner_id, media_type, url, thumb_url, width, height, duration_ms, created_at)
  SELECT tid(at, n * 4 + k), uid(author), CASE WHEN kind IN ('reel','video') THEN 'video' ELSE 'image' END,
         '/media/images/' || md5(n || '-' || k) || '.jpg', '/media/images/' || md5(n || 't' || k) || '.jpg', 1080, 1350,
         CASE WHEN kind IN ('reel','video') THEN 30000 END, at
  FROM post, LATERAL generate_series(0, CASE WHEN kind = 'carousel' THEN 2 ELSE 0 END) k WHERE kind <> 'text';
INSERT INTO post_media (post_id, media_id, position)
  SELECT id, tid(at, n * 4 + k), k FROM post, LATERAL generate_series(0, CASE WHEN kind = 'carousel' THEN 2 ELSE 0 END) k WHERE kind <> 'text';
INSERT INTO post_hashtags (post_id, tag)
  SELECT DISTINCT p.id, 'tag' || skewed(5000, 2.5) FROM post p, generate_series(1, 2) WHERE n % 2 = 0;""",
        "small tables": f"""
INSERT INTO sessions (id, user_id, user_agent, last_seen) SELECT uid(g), uid(g), 'load test', now() + interval '1 day' FROM generate_series(1, {N}) g;
-- A phone each, and a computer for one in three.
INSERT INTO e2ee_devices (id, user_id, public_key) SELECT uid(g), uid(1 + (g - 1) % {N}), md5(g::text) FROM generate_series(1, {N} + {N // 3}) g;
INSERT INTO push_devices (token, user_id, session_id) SELECT 'test-' || g, uid(g), uid(g) FROM generate_series(1, {N}) g;
INSERT INTO blocks (blocker_id, blocked_id) SELECT DISTINCT uid(a), uid(b) FROM (SELECT 1 + floor(random() * {N})::int a, 1 + floor(random() * {N})::int b FROM generate_series(1, {N // 2})) x WHERE a <> b;
INSERT INTO mutes (muter_id, muted_id) SELECT DISTINCT uid(a), uid(b) FROM (SELECT 1 + floor(random() * {N})::int a, skewed({N}, 2) b FROM generate_series(1, {N // 2})) x WHERE a <> b;
CREATE TABLE perf.story AS SELECT g AS n, (SELECT at FROM base) - (g::float8 / {N * 2}) * interval '14 days' AS at, 1 + ((skewed({N}, 1.5) * 7) % {N}) AS author FROM generate_series(1, {N * 2}) g;
INSERT INTO media (id, owner_id, media_type, url, thumb_url, created_at)
  SELECT tid(at, {POSTS * 8} + n), uid(author), 'image', '/media/images/' || md5('s' || n) || '.jpg', '/media/images/' || md5('st' || n) || '.jpg', at FROM story;
INSERT INTO stories (id, author_id, media_id, created_at, expires_at)
  SELECT tid(at, n), uid(author), tid(at, {POSTS * 8} + n), at, at + interval '1 day' FROM story;
INSERT INTO story_views (story_id, viewer_id) SELECT DISTINCT s.id, uid(1 + floor(random() * {N})::int) FROM stories s, generate_series(1, 5);
INSERT INTO ads (id, advertiser, headline, body, media_type, cta_label, cta_url, surfaces) SELECT uid(g), 'Shop ' || g, 'Headline', 'Body', 'image', 'Open', 'https://example.test', ARRAY['feed','reels'] FROM generate_series(1, 20) g;""",
    }
)

print("Joining it up")
together(
    {
        "keys": f"""
INSERT INTO message_envelopes (message_id, device_id, nonce, ciphertext)
  SELECT m.id, uid(d), 'bm9uY2Vub25jZW5vbmNlbm9uY2U=', md5(m.id::text || d) || md5(d::text) FROM msg m, LATERAL unnest(m.members) u,
    LATERAL (SELECT u AS d UNION ALL SELECT u + {N} WHERE u <= {N // 3}) d;""",
        "chats": """
INSERT INTO conversations (id, is_group, title, dm_key, created_at, last_message_at)
  SELECT uid(c.n), is_group, CASE WHEN is_group THEN 'Group ' || c.n ELSE '' END,
         CASE WHEN NOT is_group THEN least(uid(members[1]), uid(members[2])) || ':' || greatest(uid(members[1]), uid(members[2])) END,
         b.at - interval '366 days', coalesce(m.at, b.at - interval '366 days')
  FROM base b, chat c LEFT JOIN (SELECT c AS n, max(at) AS at FROM msg GROUP BY c) m ON m.n = c.n;
INSERT INTO conversation_members (conversation_id, user_id, joined_at, last_read_at)
  SELECT uid(c.n), uid(u), b.at - interval '366 days', CASE WHEN (c.n + u) % 4 = 0 THEN b.at - interval '20 days' ELSE b.at END
  FROM base b, chat c, unnest(members) u;""",
        "posts": """
INSERT INTO posts (id, author_id, kind, caption, title, like_count, comment_count, repost_count, created_at, updated_at)
  SELECT p.id, uid(author), kind, f.t || ' ' || g.t, CASE WHEN kind = 'video' THEN h.t ELSE '' END,
         coalesce(l.n, 0), coalesce(c.n, 0), coalesce(r.n, 0), at, at
  FROM post p JOIN phrase f ON f.n = 1 + p.n % 20000 JOIN phrase g ON g.n = 1 + (p.n::bigint * 7919) % 20000 JOIN phrase h ON h.n = 1 + (p.n::bigint * 104729) % 20000
  LEFT JOIN (SELECT post_id, count(*) n FROM likes GROUP BY 1) l ON l.post_id = p.id
  LEFT JOIN (SELECT post_id, count(*) n FROM comments GROUP BY 1) c ON c.post_id = p.id
  LEFT JOIN (SELECT post_id, count(*) n FROM reposts GROUP BY 1) r ON r.post_id = p.id ORDER BY at;""",
        "people": f"""
INSERT INTO users (id, username, display_name, bio, email, avatar_url, is_private, created_at, birth_date, country, follower_count, following_count, beta_badge, notifications_seen_at)
  SELECT uid(g), f || '_' || l || g, initcap(f || ' ' || l), 'A person made up for a speed test', 'p' || g || '@example.test',
         '/media/avatars/' || md5(g::text) || '.jpg', g % 10 = 0, (SELECT at FROM base) - (1 - g / {N + 1}.0) * interval '400 days', '1995-05-05', 'MY',
         coalesce(a.n, 0), coalesce(b.n, 0), g <= 1000, now() - interval '1 day'
  FROM generate_series(1, {N}) g
  CROSS JOIN LATERAL (SELECT ('{{{",".join(first)}}}'::text[])[1 + abs(hashint4(g)) % {len(first)}] f, ('{{{",".join(last)}}}'::text[])[1 + abs(hashint4(g + 7)) % {len(last)}] l) x
  LEFT JOIN (SELECT followee_id id, count(*) n FROM follows WHERE status = 'accepted' GROUP BY 1) a ON a.id = uid(g)
  LEFT JOIN (SELECT follower_id id, count(*) n FROM follows WHERE status = 'accepted' GROUP BY 1) b ON b.id = uid(g);""",
    }
)

print("Indexes")
defs = psql("SELECT indexname || '|' || indexdef FROM perf.indexes ORDER BY indexdef LIKE '%gin%' DESC, indexdef LIKE '%ON public.mess%' DESC", True)
together(dict(line.split("|", 1) for line in defs.splitlines()), quiet=True)
psql("DROP SCHEMA perf CASCADE")
extras()
print(f"Ready in {time.time() - started:.0f} s: {psql('SELECT pg_size_pretty(pg_database_size(current_database()))', True)}")
