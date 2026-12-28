# Architecture

```
browser ──► nginx (web, :8080) ──► /api/*   ──► Rust API (:8000) ──► Postgres
                │                                   │   │     └────► Redis (rate limits, OTP codes,
                │                                   │   │                   ad pacing, chat fan-out)
                │                                   │   └──► Python media worker (:8001) ──► storage
                └─────────────► /media/* ──────────────────────────────────────────────────► SeaweedFS (S3, :8333)
```

## Services

**nginx (`web/`)** serves the built React app, forwards `/api` (including the chat WebSocket)
to the API, and serves `/media` read-only from storage. It sets the security headers
(Content-Security-Policy, frame and referrer rules) and a first layer of per-address rate limits.

**API (`api/`, Rust + Axum)** owns all data and rules. Each file in `src/routes/` is one area:
`auth`, `users`, `posts` (posts, feeds, explore, tags), `search`, `comments`, `stories` (and highlights),
`messages` (chats and the WebSocket), `gifs`, `admin` (reports, moderation, ads).
`content.rs` loads posts with their media, tags and the viewer's like/save/repost state in a
fixed number of queries. `ads.rs` decides ad positions. `hub.rs` delivers chat events.

**Media worker (`worker/`, Python)** receives every upload from the API, which streams it through
without holding it in memory. It refuses files that are not real photos, videos or audio, strips photo
metadata such as GPS location, shrinks photos, converts videos to H.264 MP4 (up to 1080p) with a cover
frame and audio to AAC, and stores the results. ffmpeg runs with `-protocol_whitelist file` so crafted
files can't make the server fetch URLs.

Videos convert in a background job so an hour of footage doesn't hold a request open. Each job is a
small JSON file in `/tmp/media-jobs` (so either uvicorn process can answer for it) with its state and
ffmpeg's progress. `VIDEO_JOBS` (default 1) sets how many convert at once per process; the rest queue.
A job that stops updating for 5 minutes reads as failed. The API keeps a `media` row in `processing`
until the job reports back, and the app follows along with `GET /media/{id}`. Videos
also get a 480p version from the same ffmpeg pass, for slow connections, and those over 3 minutes a 720p one.
Photos get one of at most 800 px.

The web app checks type, size and length before uploading, shrinks big photos in the browser
(to 2048 px, which also cuts a 12 MB phone photo to well under 1 MB), retries uploads that fail on a
bad connection, and shows bytes sent, time left and conversion progress.

**Slow connections.** `web/src/boot.js` runs before the app: it shows the first screen, fetches the person's
language along with the app and tries again when a part doesn't arrive. `lib/data.js` decides when to use less
data (Settings > Data use), `lib/outbox.js` holds chat messages until there's a connection, `lib/drafts.js`
keeps unsent words, and `api/src/once.rs` makes sure that something sent twice happens once. The build packs
scripts and styles with brotli and gzip, and nginx sends those files as they are.

**Storage** is S3-compatible. Locally it is SeaweedFS; in production any S3 service works
(AWS S3, Cloudflare R2, Backblaze B2) by changing the worker's `S3_*` settings.

## Data model (Postgres)

Migrations in `api/migrations/` run automatically when the API starts.

- `users`, `follows` (with `pending` for private accounts), `sessions`
- `media`: every upload, owned by its uploader, with its `status` while a video converts and its smaller `variants`. Posts, stories, comments and messages
  reference media by id, so nobody can attach someone else's file.
- `posts` (`photo`, `carousel`, `reel`, `text`), `post_media`, `post_tags`, `post_hashtags`
- `likes`, `saves`, `reposts`, `comments` (one level of replies; `hidden` ones are only shown to who wrote them), `comment_likes`.
  Posts keep counters (`like_count` and so on) updated in the same transaction.
- `stories` (kept after 24 hours so highlights can hold them), `close_friends`, `story_views`, `highlights`, `highlight_items`
- `conversations` (one-to-one chats have a unique `dm_key`), `conversation_members`, `messages`
- `reports`, `decisions` (what moderators decided about someone, with its appeal), `admin_actions` (audit log), `ads`

The SQL function `can_see(viewer, author)` holds the privacy rule (your own posts, public
accounts, or private accounts you follow) so every query applies it the same way.

## Key behaviours

**Sessions.** Logging in creates a row in `sessions` and a signed token that names it. Every
request checks the session is not revoked and the user is not banned, so logout, "log out
everywhere" and bans take effect immediately.

**Feeds.** The home feed merges posts by people you follow with their reposts, newest first,
with keyset cursors (stable while new posts arrive). Reels and explore rank by engagement over
age: `(likes + 2·comments + 3·reposts + 2·shares + 1) / (hours + 2)^1.5`.

**Ads.** Per login session and per surface (feed, reels), Redis stores how many organic items
were served and where the next ad goes. The first ad lands at a random position from 3 to 6;
each next one 20 to 50 items later. `ads::plan` is a pure function with tests covering both rules.

**View counts.** The app gathers which posts were on screen and sends them together every few seconds. For each
post and day, Redis counts different people with a HyperLogLog, which can't list them; what goes in is a keyed
hash, and it's deleted after three days. Every 10 seconds the counts that changed are copied to `post_views` in
one query, so scrolling never writes to Postgres. Home and Explore don't read them.

**Chat delivery.** Each API instance keeps its own WebSockets and subscribes to Redis. Sending
a message publishes to `user:<id>` for each member, so it reaches people connected to any
instance. Browsers open the socket with a one-time, 60-second ticket instead of the login token,
so tokens never appear in URLs or logs. Each connection takes about 35 KB in the API and two of
nginx's connections (`nginx.main.conf` allows 16,384 per process). After a restart, browsers come back spread
out over time rather than all at once. The web app never sees its token: `web_session.rs` moves it
into a cookie on the way out.

**Rate limits.** nginx limits per address; the API adds per-account and per-action limits in
Redis (logins, sign-ups, phone codes, posts, comments, messages, uploads, reports).

**Observability.** Every response carries an `X-Request-Id`, also written in the logs.
`LOG_FORMAT=json` gives one JSON object per line. Prometheus metrics (request counts and
latency by route and status) are on port 9100, which is not exposed publicly.
`docker compose --profile monitoring up` adds Prometheus and a Grafana dashboard at http://localhost:3000.

**Links to files.** The database holds plain addresses (`/media/images/abc.jpg`). `media_links.rs` signs
them in every JSON answer and live event, in the fields listed there, and nginx asks
`/api/media-link` before serving a file. A new field that holds a file's address must be added to
`FIELDS`; `scripts/security_test.py` looks for ones that were missed.

**Housekeeping.** Hourly, the API (`housekeeping.rs`) deletes old revoked sessions and uploads that were never used.
Database triggers put the addresses of files whose rows are gone in `media_trash`; a day later housekeeping deletes
the ones nothing shows any more. A new table with a `media_id` must be added to `unused_uploads`, or its uploads
are deleted after two days.

**Keeping queries fast.** List queries that scan many posts (Explore, Shorts, search, tags) check who may see a
post with `content::visible_author`, which Postgres evaluates once per query, rather than the per-row `can_see`
SQL function; `can_see` is fine for single posts and short id lists. Follower and following counts are kept on
the `users` row by a trigger on `follows`, so lists don't count follows again. `scripts/perf/`
fills a test database with 100,000 people and measures the app under load; use it before and after changing
a list query. Lists read a bounded number of rows however large the network gets: Home takes the newest page
of each person you follow, search ranks the newest 400 matches, and unread notifications count to 200.

**Search** (`routes/search.rs`, `words.rs`). A post fits when its title and caption have every word typed, or
the start of it; a person when every word is in their name or username. Best match puts posts with the words in the
title and as whole words first, then goes by likes, comments and age. When nothing fits, it says so and tries
again: with misspelled words replaced by the closest word in recent public posts, then with posts that have at least
half of the words. Chinese and other text without spaces is compared in pairs of characters for that. Names only
fall back to nearly the same spelling. Muted people's posts and series are left out, but the people themselves can
still be found by name, so they can be unmuted.

**Answers everyone shares.** Which posts and tags are popular is the same question for everybody, so
`shared.rs` works it out once and keeps it in memory, for longer when it took longer (at most 10 minutes). The
old answer is served while a new one is made in the background. On a small network (under 2,000
posts of each kind) nothing is kept, so new posts show at once. Only ids and scores are kept: each request still
checks what this person may see. Tag counts cover public accounts only.
