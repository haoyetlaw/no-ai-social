# Security review

Last reviewed: 14 December 2026. Covers the API (`api/`), the web app (`web/`), nginx, the media
worker and the Docker setup.

## What was checked

| Area | Result |
| --- | --- |
| Passwords | Argon2 with a random salt. Login is rate-limited per account and per address. |
| Sessions | Signed tokens tied to a session row, so logout, "sign out everywhere", bans and password changes take effect at once. |
| SQL injection | Every query uses bound parameters. The few built with `format!` only insert fixed table names chosen in code. |
| XSS | React escapes all text; no `dangerouslySetInnerHTML`. Links in profiles and chats only become `http(s)` links. nginx sends a strict Content-Security-Policy, `X-Frame-Options: DENY` and `nosniff`. |
| Uploads | The worker decodes and re-encodes every photo, video and audio clip (with a decompression-bomb limit), so files are never served as uploaded. `/media` is read-only, sandboxed and `nosniff`. |
| Access control | Admin routes all require the admin role, checked on every request from the database. Private accounts, blocks and chats are enforced in SQL. |
| Rate limits | Redis limits on sign-up, login, codes, posts, comments, likes, messages, uploads, reports and more, plus nginx limits per address. |
| Secrets | Nothing secret is in the code. The API refuses to start outside test mode with the default `JWT_SECRET`. Internal ports listen on 127.0.0.1 only. |

## Fixed in this review

1. **Anyone could become an admin (critical).** `ADMIN_EMAILS` made an account admin as soon as it
   signed up or changed to a listed email, without proving it owned the address. Someone could
   register the admin's email first and take over the site. Now admin is granted only once the
   email is verified (by its link, by a password reset, or by Google). The startup promotion
   follows the same rule.
2. **Account takeover through Google (high).** Signing in with Google linked to any existing
   account with that email. An attacker could sign up with a victim's email and a password they
   know, wait for the victim to use Google, and keep access. Now, when Google claims an
   unverified account, its password, phone and sessions are removed first.
3. **Google tokens are checked locally.** Instead of Google's debug endpoint, the API verifies the
   ID token's signature with Google's published keys and checks issuer, audience, expiry and that
   the email is verified. Tests cover forged, expired, wrong-audience and HS256-swapped tokens.
4. **Login timing.** Unknown usernames answered faster than wrong passwords, which revealed which
   accounts exist. Both now take the same time.
5. **Admin guard rails.** An admin can't be banned without first removing their role (logged), and
   a banned account can't be made admin.
6. **Secrets in logs.** The server's configuration no longer prints `JWT_SECRET`, the GIPHY key or
   the SMTP password if it is ever logged.
7. **Tokens in logs.** Email links (`/verify-email`, `/reset-password`) are kept out of nginx's
   access log and send no referrer.

## Added

- Email verification and password reset, with one-time links stored only as hashes, each new link
  cancelling the last, per-address limits, and no answer that reveals whether an email has an account.
- Changing your email marks it unverified until the new address is confirmed.
- Admin > Security lists what still needs fixing before launch; Admin > Email shows delivery.

## Still to do before launch

- Set `DEV_MODE=false`, a random `JWT_SECRET`, a strong `POSTGRES_PASSWORD`, `PUBLIC_URL` with https,
  and turn on `Strict-Transport-Security` in `web/nginx.conf` (see OPERATIONS.md).
- Change the storage keys in `storage/s3.json` and the worker's `S3_ACCESS_KEY`/`S3_SECRET_KEY`.
- `docker-compose.yml` defaults `DEV_MODE` to `true` when `.env` doesn't set it, for easy local
  starts. On a server, always set it in `.env`.
- The login token lives in the browser's local storage. The CSP makes script injection hard, but an
  httpOnly cookie would be safer still; worth doing before a large launch.
- A live chat connection is checked when it opens; one that is already open isn't closed the
  moment its session is signed out (it ends when the page reloads or reconnects).
- Real SMS for phone sign-in still needs a provider.
