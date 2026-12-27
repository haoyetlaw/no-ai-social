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
- Set `TURN_SECRET` and `TURN_EXTERNAL_IP` (see OPERATIONS.md, "Set up calls").

## End-to-end encrypted messages

**What is end-to-end encrypted**

- Text, emoji, photos, videos, voice messages, GIFs, stickers, captions and story replies, in
  one-to-one chats and groups, once everyone in the chat has opened an up-to-date app. Each
  browser makes its own key pair with [libsodium](https://doc.libsodium.org/). The private key
  stays in that browser's IndexedDB.
- A message is encrypted once with a random key (`crypto_secretbox`: XSalsa20-Poly1305). That key,
  with a hash of the encrypted message, is then sealed for each current device of everyone in the
  chat (`crypto_box`: X25519 + XSalsa20-Poly1305). The hash matters in groups: everyone there knows
  the message key, and without it a member working with the server could swap in other words.
- The sealed content repeats the chat, the kind of message and what it replies to, so the server
  can't move a message to another chat or change what it answers. Text lengths are padded.
- Files are encrypted in the browser with their own key
  ([`crypto_secretstream`](https://doc.libsodium.org/secret-key_cryptography/secretstream):
  XChaCha20-Poly1305 in chunks), which travels inside the sealed message. Storage holds bytes the
  server can't read. The server can't strip details from them, so the browser does it first: photos
  are redrawn, and the location and camera boxes of MP4 and MOV files are blanked.
- A group that has started stays encrypted. Someone added without a key can't read along until they
  open the app. New members can't read earlier messages; people who leave can't read later ones.
- Encryption never turns off by itself. If a chat was encrypted and no longer can be, the app asks
  before sending anything readable.
- The setup of voice and video calls. Call audio and video are always encrypted by WebRTC
  (DTLS-SRTP), browser to browser or through the TURN relay, which can't decrypt them. The offer
  and answer that carry the DTLS fingerprints are sealed like messages, so the server can't
  quietly swap in its own keys and listen. The call screen says "End-to-end encrypted" only when
  both directions were sealed; otherwise it says "Encrypted".

**What is not**

- Shared posts. The server fetches the post for each reader, so it knows which one was sent. They
  carry an open-lock mark. A note sent along with one is encrypted.
- Metadata: who talks to whom and when, group names and members, what kind each message is, file
  sizes, reactions, read receipts, typing, and
  call times and lengths. These are needed to deliver messages and stay visible to the server.
- Messages sent before everyone had a key.

**Limits, said plainly**

- *We built on a vetted library, not a vetted messaging protocol.* There is no maintained,
  audited Signal-protocol (Double Ratchet) or MLS library that runs in the browser today, so this
  uses libsodium's standard public-key box directly. The trade-off: **no forward secrecy**. Anyone
  who steals a device's private key can read every message that was sealed for that device. Moving
  to MLS (RFC 9420) once a browser implementation is mature is the upgrade path.
- *You trust the server for keys unless you check.* The server hands out everyone's public keys.
  A malicious server could add a key of its own. Each chat's Details shows a **safety number**;
  compare it in person or on a call and mark it verified. The app also warns when the other
  person's keys change, and only accepts messages from keys listed for the sender.
- *A new browser can only read old messages with a recovery code.* Without a message backup (below),
  messages sent before a browser was set up show as "can't be read here", and losing your only device
  loses its messages.
- *A browser is a weaker vault than a phone's secure enclave.* Anyone who can run code in the page
  (a successful XSS, a malicious extension, or a compromised server sending bad JavaScript) could
  read keys. The strict CSP makes injection hard; native apps would make keys harder to reach.
  The only CSP change is `'wasm-unsafe-eval'`, which lets libsodium's WebAssembly run.
- *Signing out keeps the key* in that browser, so you can read your history when you sign back in.
  On a shared computer, remove the key in Settings > Where you're signed in > Encryption keys.

- *Groups are only as sure as their member list.* The server decides who is in a group. Every
  addition shows as a line in the chat, and the app says when someone has a new device, but a
  malicious server could hide an extra device from people who don't compare safety numbers.
- *Files aren't converted.* Videos in encrypted chats are sent as they were filmed (up to 100 MB),
  so an unusual format may not play for everyone; the viewer then offers a download. MP4 metadata
  tracks are removed from the index, but their raw samples stay in the file as unlabeled bytes.

**Message backup**

A person can turn on a backup of their chat keys, so a new phone or browser can read older messages.
The messages themselves already sit sealed on the server; the backup holds what opens them.

- The browser makes a recovery code of 130 random bits plus 10 that catch typos. The code is shown
  once and never sent. It is too long to guess, so it needs no slow password hashing. A password
  people pick themselves isn't offered: the server could try guesses against the backup offline.
- Two keys are derived from the code with keyed BLAKE2b: an X25519 key pair and a MAC key. Each device
  seals its private key for the public half (`crypto_box_seal`) and signs the entry with the MAC key.
- A device joins only when it is given the code. It never trusts a backup key the server names, or
  the server could collect private keys. It keeps the public key and the MAC key, not the code.
- Entries without a valid MAC are ignored. Otherwise the server could slip in a key it knows and forge
  messages with it.
- Restored keys only open old messages. New ones are sealed with the new device's own key, so safety
  numbers work as before.

What to know: someone with both the code and access to the account can read every message the
backup covers. Making a new code replaces the backup, but can't undo what someone already copied. We
can't recover a lost code. The server can refuse to hand over a backup or delete it, not read it.

**Moderation and search**

- Admins can't read encrypted messages. When someone reports one, the app offers to include the
  text or file the reporter sees, and the report says it was shared by the reporter. Admins can't prove
  that it is genuine (there's no message franking yet), so judge it with the account's other
  activity. Unsending a message deletes its sealed copies and its file from the server.
- There is no server-side search of message text, for encrypted chats or otherwise; chat search
  matches names. Message search runs on the device: `/messages/searchable` hands the app sealed
  messages in big pages, and the browser opens and searches them. The text stays in memory until the
  app closes or you log out; it isn't written to disk, and what you search for isn't sent. The server
  does see that you fetched your history.
