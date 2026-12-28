# Speed checks

See how the server holds up with many people on it. **Use a test database only. Never run any of this
against the real site:** it fills the database with made-up people and signs in as them.

1. Start Postgres, Redis and the API on an empty database, with `DEV_MODE=true`, so the tables exist.
2. Fill it. This needs `psql` and Python. 10,000 people take about 40 seconds and 1 GB; the default 100,000
   take much longer and about 10 GB.

   ```sh
   DATABASE_URL=postgres://social:social@localhost:5432/social python scripts/perf/seed.py 10000
   ```

   It ends with answers to comments, likes on them, series, views, close friends and highlights. A database filled
   before those existed gets them with `python scripts/perf/seed.py extras`.

3. Measure, with Node 22 or newer. `--json=file` also saves the numbers, to compare before and after a change.

   ```sh
   node scripts/perf/load.mjs each 15                 # every main request on its own
   node scripts/perf/load.mjs people 1000 20          # 1,000 people using the app for 20 seconds
   node scripts/perf/load.mjs live 4000               # live connections, then how fast messages arrive
   node scripts/perf/load.mjs uploads 20 photo.jpg 4  # 20 photos, 4 at once (needs the worker and storage)
   ```

"People" each do one thing every 10 seconds: scroll, like, search, open a chat, send a message and so on. New
requests keep coming even when the answers are slow, as they would from real people.

Run it twice and keep the second result: right after a restart the database reads from disk. The live
test goes straight to the API; set `LIVE_URL` to test through nginx.

## Results, December 2026

4 cores shared by the API, the database and the test itself; 100,000 people, 1 million posts, 6 million
follows, 3 million messages.

| | Before | After |
| --- | --- | --- |
| 100 people at once | half within 74 ms, 95% within 1.3 s, some errors | |
| 200 people at once | half within 1.6 s, 95% within 7.5 s, many errors | |
| 1,000 people at once | | half within 13 ms, 95% within 44 ms |
| 1,500 people at once | | half within 14 ms, 95% within 55 ms |
| 2,000 people at once | | half within 25 ms, 95% within 216 ms |
| 2,500 people at once | | too many: half within 4.3 s |
| Live connections through nginx | 2,044 | 6,000 or more |

### Again after the features of late December

The same machine and database, one request at a time, and then many people at once. "Before" has all the new
features; the search page looks for people, posts and series together since then, so searching does more.

| | Before | After |
| --- | --- | --- |
| Search, first page | 81 ms | 49 ms |
| Search, misspelled | 199 ms | 93 ms |
| Search posts | 65 ms | 42 ms |
| Search series | 54 ms | 23 ms |
| Explore, newest posts, far down | 547 ms | 12 ms |
| All comments on your posts, with 48,000 of them | 76 ms | 6 ms |
| 1,500 people at once | half within 12 ms, 95% within 398 ms | half within 4 ms, 95% within 34 ms |

What helped is looking up the authors of the posts that were found one at a time. Postgres can't guess how many
people a "not blocked, not muted" condition leaves, and read all 100,000 accounts to be safe.
