# Running it for real

## Going live

Follow the [launch guide](LAUNCH.md). `scripts/setup-server.sh` makes a `.env` with fresh secrets and
turns on `docker-compose.prod.yml`, which adds to the normal setup:

- Caddy on ports 80 and 443, with an automatic certificate and `Strict-Transport-Security`.
- Test mode off, and no ports open except the site's and the call server's.
- Backups every night, and limits on log files.

The API lists every unsafe setting and refuses to start: weak or sample secrets, a sample database
password, a `PUBLIC_URL` without https, or test mode on a public https address. The worker refuses
the sample storage keys. To check without starting: `docker compose run --rm --no-deps api api check`.

Good to know:

- Phone sign-in is off when `DEV_MODE=false` until an SMS provider is connected
  (`phone_start` in `api/src/routes/auth.rs` is where it plugs in).
- **Using your own proxy or load balancer instead of Caddy:** set `TRUSTED_PROXIES` to its address or
  range. Without it every visitor seems to come from the proxy and they all share one rate limit. List
  only proxies you run or pay for: anyone at a listed address can claim to be any visitor. Send the
  `Strict-Transport-Security` header from the proxy, and never serve `/media/` straight from storage:
  nginx checks that each photo link is signed and hasn't expired.
- **An existing database keeps its first password.** To change it, run
  `docker compose exec db psql -U social -c "ALTER USER social PASSWORD 'new-one'"`, then set the same
  `POSTGRES_PASSWORD` in `.env`.
- Optional: `GIPHY_API_KEY` for full GIF search, `LOG_FORMAT=json` for log collectors.

## Set up Google sign-in

You need a Google account and about 10 minutes. No client secret is needed: the browser gets
a signed ID token from Google, and the API checks it against Google's public keys, your client
ID, the issuer and the expiry.

1. Go to https://console.cloud.google.com/ and create a project (for example "Human").
2. **APIs & Services > OAuth consent screen**: choose External, fill in the app name, support
   email and your domain, and add the scopes `openid`, `email` and `profile`. While it's in
   Testing, only the test users you list can sign in; press **Publish app** when you launch.
3. **APIs & Services > Credentials > Create credentials > OAuth client ID**, type
   **Web application**.
4. Under **Authorised JavaScript origins** add your site's address, such as
   `https://human.example`, and `http://localhost:8080` for testing on your computer.
   No redirect URIs are needed.
5. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into `.env` as
   `GOOGLE_CLIENT_ID=...` and restart (`docker compose up -d`).
6. The log in page now shows Google's own button. Admin > Site > Security shows "Google sign-in is live".

When someone signs in with Google and an account already has that email: if the account had
verified its email, Google is simply linked. If it hadn't, whoever made it never proved they own
the address, so its password, phone number and sessions are removed and the account becomes the
Google user's (this stops people from registering someone else's email and waiting).

## An admin lost their phone

They can type a recovery code instead of the code from the app. If those are gone too, turn the
second step off from the server, and have them set it up again:

```
docker compose exec api api second-step-off their_username
```

## Set up email

Emails confirm addresses and reset passwords. Any provider that speaks SMTP works. Resend,
Postmark and Brevo have free tiers and are quick to set up.

1. Sign up with the provider and **verify your sending domain** (they give you DNS records: SPF,
   DKIM and usually DMARC). Mail from unverified domains lands in spam or is refused.
2. Create SMTP credentials. Typical settings:

   | Provider | `SMTP_HOST` | `SMTP_USERNAME` | `SMTP_PASSWORD` |
   | --- | --- | --- | --- |
   | Resend | `smtp.resend.com` | `resend` | your API key |
   | Postmark | `smtp.postmarkapp.com` | server API token | the same token |
   | Brevo | `smtp-relay.brevo.com` | your SMTP login | your SMTP key |
   | SendGrid | `smtp.sendgrid.net` | `apikey` | your API key |
   | Amazon SES | `email-smtp.<region>.amazonaws.com` | SMTP user | SMTP password |

   Use `SMTP_PORT=587` with `SMTP_SECURITY=starttls` (or 465 with `tls`).
3. Set `MAIL_FROM`, such as `Human <no-reply@human.example>`, on the verified domain.
4. Restart, then **Admin > Site > Email > Check email settings** to confirm the API can log in.
   Sign up with a test address to see a real verification email arrive.

What it does:

- New email sign-ups get a link to confirm their address (valid 48 hours). A bar at the top of
  the app reminds them until they do. Changing your email sends a new link and marks it unverified.
- **Forgot password?** on the log in card emails a reset link (valid 1 hour, works once). Using it
  signs out every other device. The answer is the same whether or not the address has an account.
- Only a hash of each link's token is stored, and outside test mode the copy of the email kept
  for Admin > Site > Email has the link removed, so admins and backups can't use it.
- `ADMIN_EMAILS` make someone an admin only after they confirm that email (or sign in with Google
  using it).
- People get an email about a suspension or ban a minute after it's decided, unless it was undone.
- Admins and moderators get an email when their account is signed in to from a new browser. It only goes to a
  verified address.
- Admins can mark an email verified or send someone a reset link from the user's detail panel.

Without `SMTP_HOST`, emails are recorded in Admin > Site > Email but not sent. In test mode the app shows
the links on screen instead.

## Configuration

| Variable | Used by | Default | Meaning |
| --- | --- | --- | --- |
| `DEV_MODE` | api | `false` (compose: `true`) | Test shortcuts; see README |
| `JWT_SECRET` | api | dev value | Signs login tokens and links to files (changing it signs everyone out); 32+ characters required outside dev mode |
| `DATABASE_URL` | api | local | Postgres connection |
| `REDIS_URL` | api | local | Redis connection |
| `WORKER_URL` | api | `http://localhost:8001` | Media worker |
| `ADMIN_EMAILS` | api | empty | Emails that sign up as admins |
| `OPERATOR_NAME`, `CONTACT_EMAIL` | api | empty | Who runs the site and how to reach them, shown in the privacy policy and terms |
| `GOOGLE_CLIENT_ID` | api | empty | Real Google sign-in (see above) |
| `PUBLIC_URL` | api | `http://localhost:8080` | Your site's address, used in email links |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USERNAME`, `SMTP_PASSWORD` | api | empty, 587, starttls | Sending email (see above) |
| `MAIL_FROM` | api | `Human <no-reply@localhost>` | Sender of every email |
| `GIPHY_API_KEY` | api | empty | GIF search |
| `TURN_SECRET` | api, turn | dev value | Shared by the API and coturn to sign TURN logins; 32+ random characters on a server |
| `TURN_EXTERNAL_IP` | turn | `127.0.0.1` | The server's public IP, which coturn tells browsers to relay through |
| `TURN_URLS`, `STUN_URLS` | api | port 3478 on the `PUBLIC_URL` host | Comma-separated addresses browsers use for calls |
| `FCM_SERVICE_ACCOUNT_FILE` | api | `/run/secrets/firebase-service-account.json` (the `secrets/` folder) | Firebase service account for Android push notifications; see [Android](ANDROID.md#turn-on-push-notifications) |
| `FCM_SERVICE_ACCOUNT` | api | empty | The same service account as JSON text, instead of a file |
| `CORS_ORIGINS` | api | empty | Only needed if the web app is served from a different domain |
| `LOG_FORMAT` | api | `text` | `json` for structured logs |
| `DB_CACHE`, `DB_CACHE_TOTAL` | db | `256MB`, `1GB` (server: `1536MB`, `4GB`) | Memory Postgres keeps data in, and how much it can expect to be cached in all. About a fifth and half of the server's memory |
| `WORKER_CPUS` | worker (compose) | `2` | The most processor cores that converting photos and videos may use. Can't be more than the machine has |
| `METRICS_ADDR` | api | `0.0.0.0:9100` | Prometheus metrics |
| `BACKUP_HOUR`, `BACKUP_KEEP_DAYS` | backup | `3`, `14` | Hour (UTC) of the nightly backup, and how long copies are kept |
| `OFFSITE_ENDPOINT`, `OFFSITE_REGION`, `OFFSITE_BUCKET`, `OFFSITE_ACCESS_KEY`, `OFFSITE_SECRET_KEY`, `OFFSITE_PASSPHRASE` | backup | empty | Encrypted second copy on S3-compatible storage |
| `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION` | worker | local | Storage |
| `PUBLIC_MEDIA_URL` | worker | `/media` | Address files are served from (a CDN URL in production) |
| `KEEP_ORIGINALS_HOURS` | worker | `6` | How long uploaded videos are kept as sent (in `ORIGINALS_DIR`, default `/tmp/media-originals`), so trims and crops start from full quality. Up to 1 GB each; `0` turns it off |

## Set up calls

Voice and video calls connect browser to browser. When that fails (mobile data, office Wi-Fi,
strict routers) they go through the `turn` service (coturn), which only forwards encrypted
packets. On a server:

1. Open UDP and TCP port 3478 and UDP ports 20160 to 20359 in the firewall. A one-to-one
   call uses up to four of them and a group call of six up to sixty; widen `min-port`/`max-port` in `turn/turnserver.conf` and the port
   range in `docker-compose.yml` for more calls at once.
2. In `.env`, set `TURN_EXTERNAL_IP` to the server's public IP and `TURN_SECRET` to the output
   of `openssl rand -hex 32`.
3. If the TURN server has its own name, set `TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp`
   and `STUN_URLS=stun:turn.example.com:3478`.
4. Browsers only allow the camera and microphone on `https://` sites (and `localhost`), so calls
   need HTTPS in production.

Group calls have no media server: each person sends their sound and picture to each of the others. That
keeps them end-to-end encrypted and costs the server nothing, but it's why they stop at six people.
Larger calls would need a media server (an SFU such as LiveKit) with its own encryption layer.

Test it with "Trickle ICE" (webrtc.github.io/samples): paste a TURN login from
`GET /api/calls/ice-servers` and look for `relay` candidates. The admin Security tab warns when
`TURN_SECRET` is missing or weak. coturn refuses to relay to private addresses, so it can't be
used to reach the database or other internal services.

## Scaling

One server from the [launch guide](LAUNCH.md#what-you-need) handles about 1,500 people using the app at the same
moment; [Speed checks](../scripts/perf/README.md) has the measurements and how to repeat them. Past that:

- Move video conversion to its own machine first. It takes all the processor it's given, so on one server it is
  held to `WORKER_CPUS` cores and gives way when others are busy; uploads then take longer to be ready.
- Next, give Postgres its own machine, with `DB_CACHE` at about a quarter of its memory. Slow answers come
  from the database long before the API.
- The API is stateless apart from WebSockets, and chat fan-out goes through Redis, so you can
  run several API instances behind nginx or a load balancer.
- The media worker does CPU-heavy video conversion. Run more worker containers (or raise
  `--workers`) when uploads queue up.
- nginx asks the API before it serves a file (a quick signature check, no database). For heavy
  traffic, serve `/media` from a CDN in front of the bucket and set `PUBLIC_MEDIA_URL` to it, but
  then links no longer expire unless you use the CDN's own signed addresses.
- Use managed Postgres and Redis with backups and failover for a real launch.

## Backups

The `backup` service (`backup/backup.sh`) runs every night on a server set up as above. Anywhere else,
run `scripts/backup.sh` (`scripts\backup.ps1` on Windows) when you want one. Each run:

1. Saves the database to `backups/db/`, restores that copy into a temporary database to prove it
   works, and drops it again.
2. Copies new photos, videos and audio to `backups/media/`. Files deleted from the site move to
   `backups/media-removed/`.
3. With `OFFSITE_BUCKET` set, encrypts the database copies and files (names too) and sends them to
   other storage.

Copies older than `BACKUP_KEEP_DAYS` go, so data people delete also leaves the backups after that, but
the newest three database copies always stay. The files in `backups/` are not encrypted and hold
everyone's emails and password hashes: keep them private. **Admin > Site > Security** shows how old the last
backup is and why one failed.

`scripts/restore.sh` brings one back; the launch guide explains it, and moving to a new server.
`scripts/production_test.py` tests all of this in CI by deleting everything and restoring it.

## Monitoring

- `GET /api/health` answers 200 when the database and Redis respond (used by the container healthcheck).
  The site keeps working without Redis, but live messages and calls stop arriving until it's back.
- Metrics on port 9100. `docker compose --profile monitoring up -d` starts Prometheus
  (http://localhost:9090) and Grafana (http://localhost:3000) with an API dashboard.
- Admin actions are logged in the dashboard's Audit log tab and in the API logs.

## Security notes

See [SECURITY.md](SECURITY.md) for the latest review: what was checked, what was fixed, and what
is left to do before launch.

- Passwords are hashed with Argon2. Tokens are tied to revocable sessions, and the web app
  keeps its token in a cookie scripts can't read.
- All SQL uses bound parameters. Privacy is enforced in SQL with `can_see`.
- Uploads are checked and re-encoded by the worker; only files the user uploaded can be attached.
- GIFs are only accepted from the built-in set or GIPHY's CDN.
- Containers run as non-root users. Postgres, Redis, storage and the API listen on 127.0.0.1 only.
- nginx sends a strict Content-Security-Policy and refuses writes to `/media`.
