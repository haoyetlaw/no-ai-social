# Security review

Last reviewed: 29 December 2026. Covers the API (`api/`), the web app (`web/`), nginx, the media
worker and the Docker setup.

## What was checked

| Area | Result |
| --- | --- |
| Passwords | Argon2 with a random salt. Login is rate-limited per address, per account from one address, and (more loosely) per account overall, so guessing is slow but nobody can lock someone else out. |
| Sessions | The web app's sign-in is an `HttpOnly`, `SameSite=Strict` cookie that page scripts can't read and other sites can't use. Tokens are tied to a session row, so logout, "sign out everywhere", bans and password changes take effect at once, including on open live connections. |
| SQL injection | Every query uses bound parameters. The few built with `format!` only insert fixed table names chosen in code. |
| XSS | React escapes all text; no `dangerouslySetInnerHTML`. Links in profiles and chats only become `http(s)` links. nginx sends a strict Content-Security-Policy, `X-Frame-Options: DENY` and `nosniff`. |
| Uploads | The worker decodes and re-encodes every photo, video and audio clip (with a decompression-bomb limit), so files are never served as uploaded. `/media` is read-only, sandboxed and `nosniff`. |
| Access control | Admin routes all require the admin role, or moderator for reports, appeals and posts, checked on every request from the database. Moderators can't decide about themselves. Private accounts, blocks and chats are enforced in SQL. |
| Rate limits | Redis limits on sign-up, login, codes, posts, comments, likes, messages, uploads, reports and more, plus nginx limits per address. |
| Secrets | Nothing secret is in the code. The API and worker refuse to start outside test mode with sample or weak secrets, and in test mode on a public https address. Internal ports listen on 127.0.0.1 only. |

## Fixed on 29 December 2026

Reports, appeals and what the team sees, for everything added since moderators got their tools.
`scripts/security_test.py` and `web/e2e/reports.spec.js` cover these.

1. **Changing a post after it was reported hid what it said.** Moderators only saw the new words. The same went for
   profiles, and for comments that were edited twice. A report now keeps the words as they were. They're
   cleared when the account is deleted.
2. **The team could read what wasn't theirs to read**: deleted drafts and scheduled posts, posts their author had deleted,
   and every post of private accounts, in the Content list and on a person's page. Drafts never show now,
   and the others only once someone reported them. Drafts can't be reported either.
3. **Moderators saw in the Content list that a post of their own was reported.**
4. **Reports didn't show enough to decide.** For a private account or a close friends story the team can't open the page, and
   the card had only the first photo, or a still of a video. It now has every photo, video and voice comment, the
   answers of a poll, and descriptions, which hold the words of a story made of words.
5. **Series couldn't be reported or taken down.** Their names and descriptions are public and can be searched.
6. **"Remove" and "Adults only" couldn't be undone** from a report, except by an appeal. Now they can.
7. **Appeals stayed in the queue** after the post was put back, or the suspension or ban lifted, another way.

## Fixed on 29 December 2026, second round

Changing, forwarding and deleting in chats, and reports about messages that were changed.
`scripts/security_test.py` and `web/e2e/chatting.spec.js` cover these.

1. **Deleting a chat showed as "Seen"** to the other person, for messages that were never opened. Now they can't tell.
2. **Reading a chat with someone you blocked showed** the next time they opened it. Only the live update
   was held back. The time stays as it was, also after unblocking, until you read the chat again.
3. **A deleted chat's messages came back** when the sender changed or restored one: the app got its text again and
   search found it. They could also be looked up by their id. That now only works for one that
   somebody has answered since, because the answer shows it.
4. **Forwarding could make an encrypted message readable without a question**, when the other chat wasn't encrypted yet.
   The app now asks before it sends or uploads anything.
5. **Changing a message twice hid what it said first** if someone else reported it in between. A report that was settled
   and opened again had lost the words too, and appeals showed the new words instead of the reported ones.

Also checked, and right: only the sender can change a message, not once they've left the group or either of
two people blocks the other; people who left get nothing from the chat; a private post that's forwarded shows only to
people who may see it; under-18s' limits on who can write to them hold for forwarding.

## Fixed on 28 December 2026, third round

Private chats: what could make one readable, or lose, double or lock up a message. `web/e2e/private-chats.spec.js`,
`scripts/e2ee_calls_test.py` and `scripts/key_backup_browser_test.mjs` cover these.

1. **Messages and reactions could still be stored readable** when the other person got their key while one was on
   its way, for up to minutes on a bad connection, or when someone wrote before their own browser had
   its key. The server now refuses them and the app seals them.
2. **Encryption could end without a question.** If the other person removed their keys, a browser that had only
   read the chat, never written in it, sent readable messages. Now it asks first, like the others did.
3. **A browser could lose its key** when its storage failed to read once: it made a new key and wrote it over the old
   one, and every earlier message was unreadable. Removing a key in Settings without a connection
   also deleted it here, while others went on writing to it.
4. **Open tabs didn't notice other keys.** After a key was removed or restored, other tabs couldn't send or read
   until they were reloaded.
5. **Messages could arrive twice.** A shared post, story reply or voice message was sent again when the answer to the
   first try got lost, and so was anything tried again after two hours. Every message now has a key that is
   kept with it. A second tab also offered to send again what the first was still sending.

## Fixed on 28 December 2026, second round

Comments, hidden words, Stories with close friends, the photo and video editor, and smaller versions of older
photos, together with blocking, private accounts and under-18s. `scripts/security_test.py` covers these, and
`worker/tests/test_media.py` the last one.

1. **Comments of someone you blocked stayed on your posts.** Everyone else still saw them, while you couldn't see,
   hide or delete them. Now what two people wrote under each other's posts is hidden from everyone while one
   of them blocks the other, with the replies to it. The update does this for existing blocks too.
2. **A follower you removed could stay a close friend.** On a public account they still found close friends
   stories on the profile. Removing a follower takes them off that list.
3. **Hidden words could be slipped past** with an invisible character inside a word, or two spaces or a new line in
   a phrase. And showing a hidden comment again also showed replies that had a hidden word.
4. **Hidden comments could be noticed.** The Commented tab on the writer's profile listed the post for everyone.
5. **People who blocked you could be noticed.** Their replies were counted for you, and their name was shown on
   answers to them.
6. **Stories deleted by an admin outside a report** gave their author no notice and no way to appeal. Moderators
   also saw a reported story as removed after 24 hours, though it still played in a highlight.
7. **Text comments inside a JPEG file were kept** in the photo we store. Place, device and other details were
   already dropped. Photos uploaded before this keep theirs.

Nothing was found that shows a story to someone outside its audience, apart from 2. Checked for strangers, visitors,
blocked people and close friends who don't follow an under-18: the bar on Home, profiles, highlights and their
covers, replies in chats, and the archive.

## Fixed on 28 December 2026

How the newest features work together: search, accounts for under-18s, posts for adults, sharing in encrypted
chats, AI labels, backups, and what the app keeps on the device for slow connections. `scripts/security_test.py` and
`web/e2e/last-feed.spec.js` cover these, except where it says so.

1. **Logging out left unsent messages and comments on the device.** They were only deleted when a page with a
   message or comment box had been opened since the app started. That included the text of messages for
   encrypted chats. Now they go whichever page someone logs out from.
2. **Other tabs stayed open.** After logging out in one tab, another went on showing the chat it had open. If
   someone else then logged in, it could also act as them. Other tabs now start over at once.
3. **Without a connection, logging out never reached the server.** The session went on. The app also waited
   for an answer before it deleted anything. Now the device is emptied first, and the server is told as soon as
   it can be reached.
4. **Posts for adults could be noticed by under-18s and visitors**, though never opened. Search gave the name of a
   series that only has such videos, also as the correction of a misspelled search. Searching for words in a
   hidden post gave another answer than searching for nothing. Such posts were counted under tags, in "new posts"
   and in summary emails, and got their authors suggested. (The emails were checked by hand.)
5. **Posts that were gone stayed on screen.** When Home opened with the last feed and someone was already
   reading, posts that had since been deleted, made private or marked for adults stayed there.
6. **Photos and videos stayed in the browser's cache** for up to 12 hours after logging out. The server now
   asks the browser to empty it, which browsers do over https and on localhost. Opened files from encrypted
   chats stayed in memory until the page closed; they go too (no test for that one).
7. **An under-18's invite link let anyone in.** Whoever joined with it could see their posts and write to them
   straight away. Now they ask to follow, and are only followed back if the under-18 chooses to. This goes for
   everyone whose account is private or who limits who can write or call, so it doesn't show who is under 18.

## Fixed on 27 December 2026, second round

Everything added since the round below: invite links, group calls, device approval, encrypted chats and
their backup, web and phone notifications, uploads in pieces, subtitles, appeals and suspensions, the
moderator role, the second sign-in step, what the app keeps on the device and what the API keeps in
memory for everyone. `scripts/security_test.py` and the browser tests cover these fixes.

1. **Moderators could decide about themselves.** They saw reports about their own posts, with who
   reported them, and could dismiss those, clear their own AI flags, put back a post of theirs another
   moderator had removed and answer their own appeal. Now those are left out of their lists and
   counts, and the API refuses. Admins still can, because a site may have only one.
2. **The team could publish what someone had deleted.** Putting a post back also worked on posts their
   author had deleted, even on drafts nobody had ever seen. Those stay deleted now, also when an old
   report about them is settled.
3. **Photos from stories outlived the story.** Replying to a story gave a fresh link to its photo or
   video for as long as the chat existed: after its 24 hours, and after its author went private or
   removed the follower. Now the chat follows the same rules as the story itself. The author still
   sees it, and so do people who can see it in a highlight.
4. **Two people could share a tab in a group call.** Everyone in a call sees each other's tab ids, and
   joining under someone else's sent you the messages that set up their call. Taken ids are refused.
5. **Keys of appeal links in the log.** The link a banned person gets to read and appeal the decision
   works without signing in, and nginx wrote it in its log. It's kept out now, and the page sends no
   referrer.
6. **Logging out left things behind on a shared device:** recent searches, hidden suggestions, which
   videos were watched, and notifications with names and messages. On Android, a reply typed in one
   of those was sent as whoever had logged in since. All of it goes when you log out.

## Fixed on 27 December 2026

The server as a whole, including logged-out browsing, badges, support tickets, notifications and
calls. `scripts/security_test.py` covers most of these and runs in CI.

**Who can see and do what**

1. **Private posts leaked through notifications.** Mentioning or tagging someone who doesn't follow
   a private account sent them the caption, picture and comment.
2. **Taking back an account from a stranger.** Someone could sign up with another person's email and
   add their own phone number. When the owner reset the password, the stranger could still sign in
   by phone. A reset now drops other sign-ins if the address had never been confirmed.
3. **Signed-out devices kept receiving messages.** Live connections now close when a session ends:
   signing out, changing or resetting the password, an admin's "sign out", a ban or a deletion.
4. **Admins could be banned through a report**, past the rule that their role goes first.
5. **Private accounts' "met in person" list was public**, tag search and tag counts included private
   posts, and people who blocked you showed up in likes, followers and vouches.
6. Replying to a story got around the "who can message you" setting. Anyone who knew a message's id
   could report it. You could like and answer comments by someone who blocked you.
7. Emails from us greeted people with any text a stranger typed as a name, links included.
8. A failed GIF search could write the GIPHY key to the log, and guests' ticket links were logged.

**Losing or keeping the wrong data**

9. **Process steps on posts disappeared after two days**, because the cleanup of unused uploads
   didn't know about them.
10. **Deleted files stayed online.** Deleting an account, sticker, profile picture or unused upload
    left the file readable at its address. Files are now removed about a day later, unless
    something still shows them (a photo sent in a chat stays for the other person).
11. Deleting an account left its likes and comments in other people's counts, copies of its emails,
    and groups without an admin.

**Staying up**

12. Requests could be 210 MB and take 30 minutes on every route. Now it's 2 MB and 60 seconds, except
    for uploads and encrypted messages. Database queries stop after 20 seconds.
13. The site keeps working when Redis is away (limits are counted by each API instance), and says
    "try again" when the media worker is.
14. Behind an HTTPS proxy, all visitors shared one rate limit. See `TRUSTED_PROXIES` in OPERATIONS.md.

**Second round, later the same day**

15. **Admins can add a second sign-in step**: a code from an authenticator app (TOTP). It is asked for
    after every way of signing in, codes work once, and guesses are limited to 10 an hour per account.
    It starts off, so nobody is locked out by the update; the admin dashboard asks each admin to turn
    it on. Lost phone: ten recovery codes, or `api second-step-off <username>` on the server (see
    OPERATIONS.md). The secret is stored as it is, because the server needs it to check codes, so
    treat database backups as sensitive.
16. **Links to photos and videos expire.** The API signs every file address it hands out, and nginx
    checks the signature before serving the file. A link works for 12 to 24 hours (7 days in a data
    download). Someone who may see a post can still pass its link on within that time, or save the
    file. Sample GIFs and stickers stay open: they are made to be shared, and their addresses travel
    inside encrypted messages the server can't sign.
17. **AI flags are harder to abuse.** Three accounts made in five minutes could mark anyone's post as
    disputed. Now a flag counts only from someone vouched for, or with a confirmed account at least 14
    days old, and not from people moderators keep overruling. Popular posts need more flags (up to
    10). A banned member's flags stop counting. Moderators still see every post three people flagged.
18. **The web sign-in moved out of local storage** into the cookie described above. Browsers and the
    Android app swap the token they kept for the cookie by themselves the next time they open.
19. **The data download has stories and messages.** Encrypted messages are opened on the person's own
    device, so the server still never sees them.

## Fixed on 14 December 2026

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
- Admins get an email when someone signs in to their account from a new browser, and the audit log
  gets a line. A browser is recognised by a random token in an HttpOnly cookie (`human_device`, stored
  only as a hash). Changing the password or signing out everywhere makes every browser new again.
- Admin > Site > Security lists what still needs fixing before launch; Admin > Site > Email shows delivery.

## People under 18

- Accounts of under-18s start private, out of suggestions, and with comments, tags and mentions only from
  people they chose. They can change that. What they can't change until 18: only people they follow can
  start a chat with them, add them to a group or call them. A chat they already have stays open, so
  blocking is what ends it.
- Posts marked for adults, by their author or a moderator, are left out for under-18s and visitors where
  posts are loaded (`content::hydrate`), so no list or link gets around it. Stories, comments and messages have no such mark.
- Nobody but the person and admins gets the birthday or whether someone is under 18 (`under_18` is only in `/me`).
  A refused call or message says the same as when an adult chose that setting. Most new accounts of
  under-18s are private, though, so someone could guess.
- Everything goes by the birthday people type.

## Still to do before launch

- Set the server up with [the launch guide](LAUNCH.md). It makes the secrets, turns on https and backups,
  and closes test mode; the API refuses to start with unsafe settings.
- Have a lawyer read the privacy policy and terms (`web/src/legal`). They describe what the app does,
  but a lawyer hasn't checked them.
- The minimum age (13, or more in some countries) goes by the birthday and country people type. Some
  countries ask for proof of age, which the app doesn't do ([launch guide](LAUNCH.md), step 1).
- Videos and audio from before 27 December 2026 could contain the place they were recorded. After the
  update the server cleans them one by one; it's done when the `media_scrub` table is empty. Copies
  people already downloaded, and backups from before (kept 14 days), aren't changed.
- Serving files from a CDN (`PUBLIC_MEDIA_URL`) skips the expiring links. Use the CDN's own signed
  addresses, or leave `PUBLIC_MEDIA_URL` alone while there are private accounts.
- Posts people delete, unencrypted messages they unsend and content the team removes are hidden, not
  erased, so reports can still be reviewed. The text shared in message reports is kept too, and what reported posts, comments and profiles said at the time. Decide how long to keep them and purge them after that.
- Every admin should turn on the second sign-in step (Settings > Sign-in details), and verify their
  email so sign-in alerts can reach them.
- Real SMS for phone sign-in still needs a provider.

## What stays on the device

- Home's last ten posts and your own profile are kept in the browser for half a day, so the app opens
  with them at once. A post you're still making is kept with its photos and videos for up to two days.
- Recent searches, suggestions you hid and how far you got in videos are kept until you log out.
- Messages and comments that weren't sent are kept for up to a week. For an encrypted chat, that text isn't
  encrypted on the device.
- Logging out deletes all of these, with the notifications still showing, and so does finding out
  that the session was ended elsewhere. Until the app has asked the server, or while it has no
  connection, the last feed can still be seen.

## End-to-end encrypted messages

**What is end-to-end encrypted**

- Text, emoji, photos, videos, voice messages, GIFs, stickers, captions, shared posts, story replies
  (with which story they answer) and reactions, in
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
  before sending anything readable, also in a browser that hasn't written in that chat before.
- The server refuses readable messages, reactions and shared posts for a chat that is encrypted. The app
  looks whether it is just before sending; if the last person gets their key in between, it seals the
  message after all.
- The setup of voice and video calls. Call audio and video are always encrypted by WebRTC
  (DTLS-SRTP), browser to browser or through the TURN relay, which can't decrypt them. The offer
  and answer that carry the DTLS fingerprints are sealed like messages, so the server can't
  quietly swap in its own keys and listen. The call screen says "End-to-end encrypted" only when
  both directions were sealed; otherwise it says "Encrypted".
- Group calls work the same way between each two people in the call, so there is no media server that
  could listen. Every offer and answer names the call and both people's places in it, so the server
  can't reuse one elsewhere. The screen says "End-to-end encrypted" only when every connection is
  sealed. Like the group itself, who is let in is up to the server: everyone in the call is on screen.

**What is not**

- Metadata: who talks to whom and when, group names and members, what kind each message is (a shared
  post shows as "post"), file sizes, which message a reply or reaction belongs to and who reacted (not
  the emoji), which messages were changed or deleted, and when, read receipts, typing, and call times
  and lengths. The server needs these to deliver
  messages. Group names stay readable because notifications and calls show them.
- Messages sent before everyone had a key. Shared posts, story links and reactions sent before
  28 December 2026, or from an app that hasn't reloaded since, stay readable too. Readable messages
  carry an open-lock mark; old reactions don't.

**What the server could still work out about shared posts and stories**

The id of a shared post or story is inside the sealed message, and nothing stored links the two. But each
reader's app asks for it (`POST /messages/shared`, which isn't recorded), then loads its pictures, and the
sender's app reports one share so the post's count goes up (nginx keeps that address out of its log). Someone watching the server's traffic at that
moment, or matching the times of these requests, could guess which post was sent. Sending the
post itself inside the message would avoid that, but would keep showing posts that were deleted, made
private or removed by a moderator. Loading a GIF or sticker can be seen in the same way, by GIPHY for its
GIFs.

**Reactions**

A reaction is sealed for each current device in the chat (`crypto_box`, like a message key) and names the
chat and the message, so the server can't move it to another one. All emoji come out the same length. The
server can still hide a reaction or bring back an earlier one by the same person on the same message.
People who join a group later don't see reactions from before.

**Changed, forwarded and deleted messages**

- A changed message is sealed again from scratch, for whoever is in the chat now, and names the message it
  replaces. So the server can't put other words of the same person in its place. It could still hold a
  change back. The earlier words aren't kept, except in a report that was made before the change.
- A forwarded message is sealed anew for the other chat, files included, under new keys. That it was
  forwarded is inside, where only the people in the chat can read it. The server could still guess it from the time
  and the size of the file.
  If the other chat isn't encrypted, the app asks before it sends the message there readable.
- Deleting a chat hides it for the person who deletes it. The others keep their copies, and aren't told.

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
- *A new browser can't read old messages by itself.* Until you approve it from a device that can, or enter
  the recovery code of a message backup (both below), messages sent before a browser was set up show as "can't be read here", and losing your only device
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
- A device joins only when it is given the code, or when you approve it from a device that already joined. It never trusts a backup key the server names, or
  the server could collect private keys. It keeps the public key and the MAC key, not the code.
- Entries without a valid MAC are ignored. Otherwise the server could slip in a key it knows and forge
  messages with it.
- Restored keys only open old messages. New ones are sealed with the new device's own key, so safety
  numbers work as before.

What to know: someone with both the code and access to the account can read every message the
backup covers. Making a new code replaces the backup, but can't undo what someone already copied. We
can't recover a lost code. The server can refuse to hand over a backup or delete it, not read it.

**Approving a new device by scanning a code**

A device that can read your messages hands its keys to a new one. Either device shows a QR code and the
other scans it.

- The code holds a random 256-bit secret, and goes from screen to camera. It is also a link, for phones'
  own camera apps; the secret is after the `#`, which browsers don't send, and the page removes it from
  the address.
- When the new device shows the code, the code also holds a public key made for this one use. When the old
  one does, the new device answers with such a key, signed with the secret (keyed BLAKE2b).
- The old device shows which device is asking and waits for a yes. Then it seals its chat keys for that
  public key (`crypto_box_seal`) and signs them with the secret. The new device refuses keys without a valid
  signature, so the server can't read the keys or slip in its own.
- If the old device is part of a message backup, the new one gets what it needs to join: the backup's public
  key and MAC key, not the code.
- A code works once, for 5 minutes, and only within the same account.

What to know: someone who signs in to your account could ask you to scan their code. That's why the old
device names the device and says to approve only one that is in front of you.

**Moderation and search**

- Admins can't read encrypted messages. When someone reports one, the app offers to share it, and
  sends that message's own key. Every message has a different key, so this opens nothing else in
  the chat. The server uses it to open the exact bytes it delivered and labels the report:
  - **Verified:** the key opened the stored message, and the chat and kind inside match. The text or
    file shown is what was sent from that account.
  - **Not proven:** there was no key or nothing left to check, such as an older app version or a
    message that was already unsent. What's shown is the reporter's word.
  - **Doesn't match:** the key didn't open the message. Treat what's shown as possibly made up.
- The reporter can also include up to 5 messages from just before it, by ticking a box that is off at
  first. Encrypted ones are only kept when their key opens them, so those are genuine too. Files are
  left out.
- The proof covers the content. Who sent it, and when, comes from the server's own records, so the
  proof is meant for moderators who trust this server, not for convincing outsiders.
- A verified report keeps the message's text and the key to its file. The sealed file stays while the
  report is open and for 30 days after it's settled, even if the sender unsends the message.
- Unsending hides a message at once. Its sealed copies and file are deleted within about 40 seconds,
  which leaves time for Undo. The sender can't undo a removal by a moderator.
- People see each decision about them with its reason, never who made it, and can appeal once. Someone
  who is banned appeals with a key they get after entering the right password, or by email. It opens
  that one decision only.
- **Moderators** handle reports, appeals and AI disputes, remove posts, and warn or suspend people for
  up to 30 days. They can't ban, see emails, phone numbers or sign-in addresses, change roles or
  settings, or act against anyone on the team. The second sign-in step and sign-in alerts work for
  them too.
- Someone who is suspended can read, delete their own things, change settings, block, report and write
  to support. Everything else that writes is refused in one place (`open_to_suspended` in `auth.rs`),
  so new routes are closed to them unless they're added there.
  A suspension, a ban or deleting the account also ends their calls at once (`calls::hang_up`).
- There is no server-side search of message text, for encrypted chats or otherwise; chat search
  matches names. Message search runs on the device: `/messages/searchable` hands the app sealed
  messages in big pages, and the browser opens and searches them. The text stays in memory until the
  app closes or you log out; it isn't written to disk, and what you search for isn't sent. The server
  does see that you fetched your history.
