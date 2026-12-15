# Speed checks

A repeatable way to see how fast the main screens are on a big network.

1. Start the stack (or just Postgres, Redis and the API) on an empty database and let the API run its migrations.
2. Fill it with fake data: 20,000 people, 2 million follows, 400,000 posts, likes, comments and notifications.

   ```sh
   psql "$DATABASE_URL" -f scripts/perf/seed.sql   # about 1.5 minutes
   ```

3. Make the test account: register `perfme` with the password `Sup3rSecret!pass`, then make it an admin
   who follows 300 people:

   ```sql
   UPDATE users SET role = 'admin' WHERE username = 'perfme';
   INSERT INTO follows (follower_id, followee_id, status)
   SELECT (SELECT id FROM users WHERE username = 'perfme'), id, 'accepted'
   FROM users WHERE username <> 'perfme' ORDER BY username LIMIT 300;
   ```

4. Time each endpoint (median of N runs) and save the numbers:

   ```sh
   python scripts/perf/bench.py 7 before.json
   ```

Run step 4 before and after a change and compare the two files. Never run the seed on a real database.
