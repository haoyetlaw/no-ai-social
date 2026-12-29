# API reference

All routes are under `/api`. Requests and responses are JSON unless noted. Send the login token
as `Authorization: Bearer <token>`. Errors look like `{"error": "message"}` with a matching HTTP
status (400 bad input, 401 not logged in, 403 not allowed, 404 not found or not visible to you,
409 conflict, 413 too large, 429 slow down). Lists return `{"items": [...], "next": "<cursor>"}`;
pass `?cursor=<next>` for the next page. `next` is `null` on the last page.

The web app sends `X-Human-Web: 1` instead of a token. Sign-in routes then set an `HttpOnly` cookie and
leave `token` out of the answer, and the cookie is only accepted together with that header.

Addresses of photos, videos and audio (`/media/...?e=...&s=...`) are signed and stop working after 12
to 24 hours, so don't store them: ask for the post, message or profile again.

Logged-out visitors can read without a token: profiles and their posts, single posts, comments,
`/feed`, `/explore`, `/reels`, search, tags, `/me/suggestions` and stories. They see public
accounts only, never private ones, and no ads. Everything that changes something (liking,
commenting, following, messaging, posting) answers 401 without a token.

## Accounts

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/auth/config` | Which sign-in methods are on, Google client id, dev mode |
| POST | `/auth/register` | `{email, password, username, display_name, birth_date, country, guardian_ok?}`: `birth_date` (`YYYY-MM-DD`) and `country` (two letters, such as `MY`) are required outside test mode; under 13, or the higher age some countries set, gets a 403, and under 18 needs `guardian_ok: true` |
| GET | `/usernames/{name}` | Can this username be picked? `{available, reason?, suggestion?}`. For checking while someone types; at most 200 per address every 10 minutes |
| POST | `/auth/login` | `{identifier, password}` where identifier is email or username |
| POST | `/auth/phone/start` | `{phone}`; sends a code (in dev mode the code is returned as `dev_code`) |
| POST | `/auth/phone/verify` | `{phone, code, username?, display_name?}` (name needed only the first time) |
| POST | `/auth/google` | `{credential}` (Google ID token); in dev mode `{dev_email, dev_name}` |
| POST | `/auth/second-step` | `{ticket, code}`. When an account has a second step, every sign-in route answers 403 with `{error, second_step: ticket}` instead of a session. Send the ticket (valid 5 minutes) with a code from the authenticator app or a recovery code; same answer as login |
| POST | `/auth/web-session` | With a `Bearer` token and `X-Human-Web: 1`: moves that session into the web app's cookie |
| POST | `/auth/app/google` | For the Android app's browser sign-in: `{challenge}` plus the same fields as `/auth/google`. Returns a one-time `{code}` instead of a session |
| POST | `/auth/app/finish` | `{code, verifier}`: the app trades the code for a session. `challenge` is the base64url SHA-256 of `verifier` |
| POST | `/auth/logout`, `/auth/logout-all` | Ends this session, or every session |
| POST | `/auth/email/verify/send` | Signed in. Emails a new link to confirm your address (5 an hour). Test mode returns it as `dev_link` |
| POST | `/auth/email/verify` | `{token}` from the link. Works signed in or out. Makes listed `ADMIN_EMAILS` admins |
| POST | `/auth/password/forgot` | `{email}`. Always answers `{sent: true}`; emails a reset link if the account exists (test mode: `dev_link`) |
| POST | `/auth/password/reset` | `{token, new_password}`. Signs out every device, verifies the email, and signs in (same answer as login) |

`/auth/register` and `POST /me/email` include `dev_email_link` in test mode without an email
provider. `/me` has `email_verified`. `/auth/config` adds `email_enabled`, `email_dev_mode` and
`password_reset_enabled`.

Admin only: `GET /admin/pulse` (this week vs last, and counts that need attention),
`GET /admin/security` (setup checks, sign-in providers, admins; never secrets),
`GET /admin/emails?status=` (last 100 emails), `POST /admin/email/test` (log in to the SMTP server
without sending), `POST /admin/users/{id}/verify-email`, `POST /admin/users/{id}/password-reset`.
`GET /admin/users` also takes `role=admin|user` and `verified=yes|no`.
| GET / PATCH | `/me` | Your account; PATCH `{username?, display_name?, bio?, website?, pronouns?, is_private?, dm_policy? and call_policy? (everyone/following/none), comment_policy? (everyone/followers), tag_policy? (everyone/following/none), hide_like_counts?, notify_off? [kinds]}` |
| POST | `/me/password` | `{current_password?, new_password}`; current password needed if you have one. Signs out your other devices |
| POST | `/me/email` | `{email, password?}` |
| POST | `/me/phone/start`, `/me/phone/verify` · DELETE `/me/phone` | `{phone}` then `{phone, code}`; removing needs another way to sign in |
| GET / DELETE | `/me/sessions` · DELETE `/me/sessions/{id}` | Where you're signed in; DELETE without an id signs out every other device |
| GET | `/me/export` | Your profile, posts, stories, comments, chats (without their messages), following and followers as JSON. File links in it work for 7 days |
| GET | `/me/export/chats/{id}?before=` | A chat's messages for the download, 200 at a time, newest first. Encrypted ones come sealed, as in the chat itself |
| GET | `/me/second-step` | `{on, recovery_left}` |
| POST | `/me/second-step/start` | Admins and moderators only. `{password}`; returns `{secret, uri}` for an authenticator app. Nothing changes yet |
| POST | `/me/second-step/confirm` | `{code}` from the app. Turns the second step on, signs out your other devices and returns `{recovery_codes}`, shown once |
| POST | `/me/second-step/off`, `/me/second-step/recovery` | `{code}`. Turns it off, or replaces the recovery codes |
| POST | `/me/delete` | `{confirm: your username, password?}`. Can't be undone |
| GET | `/site` | Public: `{announcement, signups_open, operator_name, contact_email}` |
| POST | `/me/birthday` | `{birth_date, country, guardian_ok?}`, once, when `/me` says `needs_birthday`. Being too young locks the account (403); under 13 it is deleted after 30 days. Under 18, here and at sign-up, the account becomes private and only people they follow can write, call, tag or mention them; `PATCH /me` then refuses `everyone` for `dm_policy` and `call_policy` (403) until `/me` says `under_18: false` |
| POST / DELETE | `/me/avatar` | Multipart `file` |
| GET | `/me/follow-requests` | POST `/me/follow-requests/{username}/accept` or `/decline`. Turning `is_private` off accepts everyone waiting and tells them |
| GET | `/users/{username}` | Profile with counts and follow state. This and everything under it answers 404 to someone they blocked |
| POST / DELETE | `/users/{username}/follow` | Follow (pending if private) / unfollow |
| POST / DELETE | `/users/{username}/post-alerts` | Be told each time someone you follow posts (`post` notifications), or stop. `GET /users/{username}` returns `notify_posts` |
| DELETE | `/users/{username}/follower` | Remove someone who follows you. They're no close friend of yours any more either |
| GET | `/users/{username}/followers`, `/following` | 30 at a time, newest first: `?offset=30` for the next ones, `?q=` for those with that in their name. Each has your `follow_status` and `follows_you` |
| GET | `/search/users?q=` | |
| GET / POST | `/me/invite` | Your invite link: `{code, url, joined, mutual}`. `mutual`: whether you'd follow whoever joins with it by itself. That's only when your account is public and everyone can write to and call you. POST makes a new one and the old one stops working |
| GET | `/invites/{code}` | `{from, mutual}`: who an invite is from. No sign-in needed. 404 while they're suspended, and for someone they blocked |
| POST | `/invites/{code}` | Joins with an invite: you follow the sender, or ask to when they're private (`asked`). If the link is `mutual` they follow you too, or ask to when you're private (`waiting`). Only for accounts under 7 days old, once each, and 50 a day per link; otherwise `connected` is false and nothing changes |
| GET | `/me/suggestions` | People followed by people you follow (with `mutual_count`, `followed_by`), then popular public accounts that have posted. `?tags=film,music` puts people who post with those tags first (`tag_matches`) |

## Posts and feeds

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/media` | Multipart `file`; returns the media with `status`. Photos (up to 20 MB), videos (up to 1 hour and 1 GB), audio (up to 5 min). `?wait=0..20` sets how many seconds a video upload waits for its conversion (default 20) |
| POST | `/uploads` | Starts a big file that is sent in pieces: `{name, type, size, sealed?}` (`sealed` for an encrypted chat's file). Returns `{id, piece_size, next, pieces}` |
| POST | `/uploads/{id}/{n}` | Piece `n`, from 0 and in order. The body is its bytes (`application/octet-stream`): `piece_size` of them, fewer in the last. Sending a piece twice is fine |
| GET | `/uploads/{id}` | Where it stopped: send piece `next`. Unfinished uploads are kept for a day after their last piece |
| POST | `/uploads/{id}/finish` | All pieces are there. Answers like `POST /media` (also `?wait=`) or `POST /media/sealed`. Asking again gives the same upload |
| DELETE | `/uploads/{id}` | Forgets an unfinished upload |
| GET | `/media/{id}` | Your own upload: `status` (`processing`, `ready` or `failed`), `progress` (0 to 1) and `error` |
| POST | `/media/{id}/edit` | Change one of your ready videos: `{start_ms?, end_ms?, crop?: {x, y, w, h}, turn?, flip?, mute?, overlay?}` (times in ms of the upload; `turn` in clockwise degrees, 0, 90, 180 or 270, then `flip` left to right, then `crop` as shares 0 to 1 of the picture as shown by then; `mute` leaves the sound out; `overlay` is a see-through PNG in base64, at most 3 MB, laid over the finished picture). Answers a **new** media item that converts like an upload (`?wait=0..20`, default 3); the original stays as it was |
| POST | `/media/{id}/cover` | Multipart `file` (a picture, up to 8 MB): sets your ready video's cover (`thumb_url`). `ai_label` is what the original said, if the app cropped it first (see Human signals) |
| POST | `/posts` | `{kind: photo/carousel/reel/video/text, title (videos, 1 to 100 characters), caption, media_ids, tagged, comments_disabled, adults_only}`. `adults_only` keeps it from under-18s, accounts without a birthday and visitors, for whom it's a 404; `PATCH` changes it, unless a moderator set it (`adults_only_by_team`). Reels and carousel videos are up to 3 min; `video` is one long video |
| GET / PATCH / DELETE | `/posts/{id}` | PATCH `{caption?, title?, comments_disabled?}` |
| POST | `/posts/{id}/restore` | Undo deleting your own post, within 2 minutes. Returns the post. |
| POST / DELETE | `/posts/{id}/like`, `/save`, `/repost` | |
| GET | `/posts/{id}/likes` | |
| POST | `/posts/{id}/share` | `{method: "dm" or "link", usernames?, conversation_ids?, note?}`. 409 `keys_changed` when one of the chats is encrypted: then nothing is sent, and the app seals the post for each chat itself |
| GET | `/feed` | People you follow, plus reposts, with ads mixed in (`type: "post"` or `"ad"`). Logged out: the newest posts from public accounts, no reposts or ads |
| GET | `/feed/new?since=` | `{ "count": n }`: posts and reposts by others since a feed page's `as_of`, up to 50. Takes `type` like `/feed` |
| GET | `/reels`, `/explore` | Ranked; reels also carry ads. `/feed` and `/explore` take `?type=all/videos/shorts/photos/words`; `/explore` also `?sort=popular` (default) or `new` |
| GET | `/search/posts?q=&type=&sort=&offset=` | Posts with every word, or the start of it, in the title or caption. `sort` is `best` (default) or `new`. When nothing fits, `corrected` is the search with its spelling put right that `items` are for, or `match` is `"some"` and `items` have at least half of the words |
| GET | `/search/top?q=` | The best few of each kind at once: `items`, `match` and `corrected` as above |
| GET | `/search/series?q=&offset=` | Series by name and description, each with its `author`; may have `corrected` |
| GET | `/users/{username}/posts?tab=` | `posts`, `reels`, `reposts`, `tagged`, `commented` |
| GET | `/me/saved` | |
| GET | `/tags/{tag}/posts`, `/search/tags?q=` | Tag search: the tag itself, then tags that start with it, have it inside, or are spelled nearly the same |

## Comments

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/posts/{id}/comments` | GET `?sort=`: `old` (default), `new` or `top` (most liked), with the pinned comment first. POST `{body?, parent_id?, reply_to?, gif_url?, media_id?}` (photo or audio media). `reply_to` is the reply under `parent_id` that this one answers; whoever wrote it is notified, and `reply_to_name` shows who that is |
| GET | `/comments/{id}` | Where a link to one comment (`/p/{post}?c={comment}`) leads: `{comment, reply}`. For a reply, `comment` is the one it's under |
| PATCH | `/comments/{id}` | `{body}`: your own, for 15 minutes. It then has `edited: true`. Moderators see what a reported comment said at first |
| GET | `/comments/{id}/replies` | |
| DELETE | `/comments/{id}` | By the author or the post owner |
| POST | `/comments/{id}/restore` | Undo deleting a comment, within 2 minutes and only by whoever deleted it. Its replies come back too. `{restored}` is how many. |
| POST / DELETE | `/comments/{id}/like` | `liked_by_author` on a comment says that the post's author liked it |
| POST / DELETE | `/comments/{id}/pin` | The post's author keeps one comment first |
| POST / DELETE | `/comments/{id}/hide` | The post's author hides a comment and its replies from everyone but the people who wrote them, who aren't told. Hidden ones aren't in `comment_count` or in notifications |
| GET | `/me/comments?filter=` | Other people's comments on all your posts, newest first: `all`, `waiting` (you haven't answered) or `hidden`. Items are `{id, comment, post, hidden}`, where `hidden` is `""`, `words` or `author` |

`PATCH /me` takes `hidden_words`: up to 200 words or phrases of at most 50 characters. A new or edited comment on
your posts with one of them (as a word of its own, in any case, also with invisible characters in it) is hidden, and nobody is notified.
| GET | `/gifs/search?q=` | GIPHY when configured, otherwise the built-in set |

## Stories and highlights

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/stories` | `{media_id, caption?, alt?, close_friends?}`; visible for 24 hours. Or several, posted together or not at all: `{items: [{media_id, caption?, alt?}], close_friends?}`, at most 10. Returns `{id, ids}` |
| GET | `/stories/feed` | The story tray |
| GET | `/users/{username}/stories` | |
| POST | `/stories/{id}/view` · GET `/stories/{id}/viewers` · DELETE `/stories/{id}` | |
| POST | `/stories/{id}/restore` | Undo deleting a story, within 2 minutes and only by whoever deleted it. It's back in its highlights too |
| GET / PATCH | `/me/close-friends` | Who sees your stories with `close_friends: true`, wherever they show: tray, profile, highlights and chats. PATCH `{add?: [user id], remove?: [user id]}`, at most 500 people. Only you can read the list, and nobody is told |
| GET | `/me/stories/archive` | All your past stories |
| POST | `/stories/{id}/reply` | `{body}` or `{reaction}` (one of ❤️ 😂 😮 😢 🔥 👏 😍 🙌); arrives in your chat with the author, with the story attached: `story` on the message, `{id, expired: true, unavailable: true}` once you can't watch it any more |
| POST | `/highlights` | `{title, story_ids, cover_url?}`; at most 150 stories, played in the order given |
| GET / PATCH / DELETE | `/highlights/{id}` | PATCH `{title?, add?, remove?, order?, cover_url?}`. `order`: story ids in their new order; ones left out keep their place after them |
| GET | `/users/{username}/highlights` | Without the ones that have nothing in them for the viewer. A cover taken from a story goes when the story does |

## Messages

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/conversations` | Up to 100 chats, pinned ones first; `?before=` the last one's `last_message_at` for older ones. POST `{usernames, title?}`; one name opens the one-to-one chat |
| GET / PATCH / DELETE | `/conversations/{id}` | PATCH renames a group. DELETE deletes the chat for you only: earlier messages are gone from your history, search and download, and it's back in the list when someone writes. Your other tabs get a `cleared` event |
| POST | `/conversations/{id}/members` | `{usernames}` |
| DELETE | `/conversations/{id}/members/{username}` | Remove someone (group admins), or yourself to leave |
| GET / POST | `/conversations/{id}/messages` | POST `{kind: text/image/video/gif/sticker/voice/post, body?, media_id?, gif_url?, post_id?}` (a sticker is either an emoji in `body` or an image `sticker_id`; image, video and voice may carry a caption in `body`; `forwarded: true` marks one from another chat); GET pages with `?before=`, or `?after=` for newer ones. `?around={message id}` opens the chat at that message. Those two also return `newer_cursor` |
| POST | `/conversations/{id}/read`, `/typing` | Reading answers with `from` and `to`: what was sent between them was new to you. Sending a message doesn't mark the chat as read; this does. `unread_count` leaves out calls you took part in or declined. Typing events carry `username` |
| PUT | `/conversations/{id}/prefs` | `{pinned?, muted?, mute_minutes?, unread?}`; only changes your own list. `mute_minutes` mutes for that long, `unread` marks a chat as unread until you open it. Up to 5 pinned chats; muted chats don't count toward the badge. Conversations carry `pinned`, `muted`, `muted_until`, `marked_unread`, and each member's `last_read_at` (for Seen; it stands still for the other person while either of two people blocks the other) |
| GET | `/conversations/{id}/media` | Photos, videos and GIFs sent in the chat, newest first (up to 60) |
| PUT | `/messages/{id}` | `{body}` changes the words or caption of a message you sent in the last 15 minutes. Encrypted: `{sender_device, sealed, envelopes}`, the whole message sealed again, with its own id as `e` inside. Messages carry `edited_at`, and everyone in the chat gets an `edit` event |
| DELETE | `/messages/{id}` | Unsend your own message |
| POST | `/messages/{id}/restore` | Undo unsending, within 30 seconds. Not for messages a moderator removed |
| POST | `/ws/ticket` | One-time ticket, valid 60 seconds |
| GET | `/ws?ticket=` | WebSocket. Events (`type`): `hello`, `message`, `unsend`, `restore` (an unsent message is back, sent like `message`), `decision` (a moderator decided something about you), `read`, `typing`, `reaction`, `call`, `group_call`, `key_backup` (your backup was started, replaced or turned off), `device_link` (`id` changed; `asking: {device_id, label}` when a new device of yours shows a code) |

## End-to-end encryption

Messages are encrypted in the browser with libsodium, in one-to-one chats and groups. See
[SECURITY.md](SECURITY.md#end-to-end-encrypted-messages) for what is and isn't protected.

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/e2ee/devices` | Your devices' public keys. POST `{public_key (base64, 32 bytes), label?}` registers this browser and returns `{id}`. Up to 10; past that, the longest-quiet one is removed |
| POST | `/e2ee/devices/{id}/seen` | Keeps a device active. After 90 quiet days a device stops getting messages, unless it is the last one that person used. 404 means the key was removed; make a new one |
| DELETE | `/e2ee/devices/{id}` | Remove one of your device keys |
| GET / POST | `/e2ee/backup` | Your encrypted key backup: `{backup: null}` or `{backup: {id, public_key, created_at, keys: [{device_id, sealed, mac}]}}`. POST `{public_key, keys, replaces?}` starts one. `replaces` must be the id of the current backup when there is one, else 409 |
| POST | `/e2ee/backup/{id}/keys` | `{keys}`: adds or updates keys of your own devices. 404 means the backup was replaced or turned off |
| DELETE | `/e2ee/backup/{id}` | Turn the backup off |
| POST | `/e2ee/links` | Approve a new device by scanning a code. `{side: "new", device_id}` when the new device shows the code, `{side: "old"}` when the old one does. Returns `{id, expires_in: 300}` |
| GET / DELETE | `/e2ee/links/{id}` | `{id, side, device_id, label, device_since, public_key, key_mac, sealed, sealed_mac}`, for you only. DELETE when done or to call it off. 404 once it's gone |
| POST | `/e2ee/links/{id}/offer` | `{device_id, public_key, mac}` from the new device, after it scanned an "old" code. Once |
| POST | `/e2ee/links/{id}/keys` | `{sealed, mac}` from the old device. Once |
| GET | `/messages/searchable` | Text, photo and video messages from all your chats, newest first, for searching on the device. `?conversation=` for one chat, `?before=` for the next page. Up to 300 messages or about 2 MB a page |
| GET | `/conversations/{id}/keys` | `{end_to_end, was_encrypted, is_group, members: [{user_id, devices, past_devices, former?}]}`, each device `{id, public_key}`. `end_to_end` is true once everyone has a device; a group that has started stays true. `was_encrypted` without `end_to_end`: ask before sending anything readable. `former` marks people who left |
| POST | `/media/sealed` | Multipart `file`, already encrypted, up to 101 MB. Returns `{id, url}`. Use it in a message within a day |
| POST | `/conversations/{id}/messages` | Sealed: `{kind, body: "", sender_device, sealed: {nonce, ciphertext}, envelopes: [{device_id, nonce, ciphertext}], file_id?}`. `kind` is text, sticker, gif, post, image, video or voice; the last three need `file_id`. One envelope per current device of everyone in the chat. 409 `keys_changed` means that set changed; fetch keys and seal again. A readable message gets the same answer in a chat that is encrypted. With an `X-Request-Key` (a UUID), the same key again is the same message, however much later |
| POST | `/messages/shared` | `{posts?: [id], stories?: [id]}`, up to 200 together: the posts and stories named inside sealed messages. Returns `{posts, stories}` with what you may see. A story you can't see any more comes as `{id, expired: true, unavailable: true}`; a post is left out |
| POST | `/messages/quoted` | `{ids}`, up to 200: messages that others reply to, to show what they said. Only from your chats, and from before you deleted one only what was answered since |
| PUT | `/messages/{id}/reaction` | Sealed: `{sender_device, envelopes}` instead of `{emoji}`, for the same devices as a message. 409 `keys_changed` as above, also for an `{emoji}` in an encrypted chat |
| POST | `/stories/{id}/reply` | `{message: <sealed text or sticker>}` instead of `{body}` or `{reaction}`. For older apps: it tells the server which story it answers. Now the app sends a normal sealed message with `story` inside |

Encrypted messages come back with `encrypted: true`, an empty `body`, `sender_device`,
`sender_key`, `sealed`, and only the `envelopes` for the viewer's own devices.

- An envelope (`crypto_box`) holds JSON `{v: 2, k: message key, h: BLAKE2b-256 of the ciphertext}`.
- A sealed reaction comes back as `{user_id, username, emoji: "", encrypted: true, sender_key, envelopes}`.
  Its envelopes hold `{v: "reaction", c: conversation_id, m: message_id, e: emoji, p: padding}`.
- `sealed` (`crypto_secretbox` with that key) holds JSON padded to a multiple of 160 bytes:
  `{c: conversation_id, kind, r: reply_to or null, body, url?, media?, post?, story?}`. `post` and
  `story` are ids, of a shared post and of the story it answers. `url` is a GIF's or
  sticker's address. `media` is `{key, type, size, w?, h?, ms?, cover?, peaks?}`.
- The file is a `crypto_secretstream` header, then chunks of 256 KB.
- Older one-to-one messages have no `sealed`; their envelopes hold `{v: 1, c, body}`. The API still
  accepts them.

## Calls

One-to-one voice and video calls over WebRTC. The API rings, relays signaling and hands out
TURN logins; audio and video go between the browsers, or through the TURN server.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/calls/ice-servers` | `{ice_servers, ttl}` for `RTCPeerConnection`: STUN, plus TURN with a login valid 12 hours (coturn REST-API format) |
| POST | `/conversations/{id}/calls` | `{kind: audio or video, client_id}` starts ringing. If they are calling you at that moment, it answers their call instead: you get that one back, `active`. Asking again with the same `client_id` gives the same call. 409 if they don't take calls from you (`call_policy`), or if either side is already in a call ("busy" is logged as missed) |
| GET | `/calls/active` | The call ringing or going on for you, if any |
| GET | `/calls/{id}` | One call |
| POST | `/calls/{id}/accept` | `{client_id}`, the person being called. Other tabs stop ringing. Fine to repeat with the same `client_id` |
| POST | `/calls/{id}/decline`, `/calls/{id}/end` | Decline (callee) or hang up (either side). Unanswered calls end as missed after 45 seconds |
| POST | `/calls/{id}/alive` | Each side checks in every 30 seconds. An active call nobody checks in on for 90 seconds is over. `{active: false}` means it ended |
| POST | `/calls/{id}/signal` | `{client_id, data}` relayed to the other side's tab. The web app sends `{kind: sealed, sender_device, envelopes, sealed}` for offers and answers (sealed like messages, for the other person's devices only), `{kind: ice, n, candidate}` and `{kind: media, mic, cam}`. `n` numbers the caller's offers, so that one can be sent again when it or its answer got lost |

Live events have `type: "call"` and `event`: `ring` (with `call`), `accepted` (with `call`),
`signal` (`call_id`, `to_client`, `data`) and `ended` (`call_id`, `status`: ended, missed or
declined, `seconds`). Each finished call adds a `kind: "call"` message to the chat whose
`body` is JSON `{kind, status, seconds}`.

### Group calls

One call at a time per group, for up to 6 people. Everyone connects to everyone else directly.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/conversations/{id}/group-call` | `{call}`, null when nobody is calling |
| POST | `/conversations/{id}/group-call` | `{kind: audio or video, client_id, mic?, cam?}` joins the call, or starts one of that `kind`. From a second device it moves you there. 409 when it's full, you're in another call or someone else in it has that `client_id` |
| GET | `/group-calls/active` | `{calls}` ringing for you or that you're in |
| POST | `/group-calls/{id}/decline` | Stops the ringing on your devices. You can still join |
| POST | `/group-calls/{id}/leave` | `{client_id}`. The call ends with the last person |
| POST | `/group-calls/{id}/alive` | `{client_id}` every 30 seconds; after 90 without, you've left. Also when the live connection drops, and to answer a `still_there` event: a tab whose connection dropped and that says nothing for 8 seconds has left. `{in_call: false}` means join again |
| POST | `/group-calls/{id}/state` | `{client_id, mic, cam}` |
| POST | `/group-calls/{id}/signal` | `{client_id, to, data}` relayed to the tab `to`, if you're both in the call |

A call is `{id, conversation_id, title, kind, rev, started_by, created_at, ended_at, people: [{user,
client_id, seq, mic, cam}], ringing: [user], max_people}`. Every change sends the whole call to the
group as `{type: "group_call", event: "update", call}`; ignore one with a lower `rev` than you have.
Of two people, the one with the higher `seq` makes the offer. Other events are `signal` (`from`,
`from_client`, `to_client`, `data`) and `removed` (you're no longer in the group). Starting a call
rings groups of up to 12 people for 45 seconds, except people who muted the group, are in another call
or have a block with the starter. When it's over, the chat gets a `kind: "call"` message with
`{kind, group: true, people, status: ended or missed, seconds}`.

## Notifications

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/notifications?filter=` | Newest first. `filter`: `all` (default), `unread`, `mentions` (comments, replies, mentions, quotes, tags), `likes` (likes, comment likes, reposts) or `people` (follows, requests, vouches, met, credits) |
| GET | `/notifications/unread` | `{count, unread, by_filter}`: `count` is new since the list was last opened (the badge); `unread` and `by_filter` count unread items |
| POST | `/notifications/seen` | The list was opened: clears the badge, leaves items unread |
| POST | `/notifications/read` | `{ids?, post?, read?}`: marks those, the ones about that post, or all when both are left out read, or unread with `read: false` |
| POST / DELETE | `/posts/{id}/alerts-off` | Turns notifications about one post off (likes, comments, replies, mentions, quotes) or on again. Posts carry `alerts_off` |
| DELETE | `/notifications/{id}` | Removes one from your list |
| POST | `/email/unsubscribe?token=` | Turns the email summary off with the signed token from one, no sign-in needed |

Live: each new notification is pushed on the WebSocket as `{type: "notification", id, kind, actor, post_id, push, others, url, tag}`. `push` says whether a device should show it now, going by the person's choices below. Then `url` is the page to open, `others` how many more people did the same since the list was last opened, and a new alert takes the place of the one with the same `tag`.

Likes, comments, reposts, followers and follow requests pile up: a device buzzes for the first few on a post, then at 5, 10, 25 and so on, until the person opens the list or the post. The list always has all of them.

Notification preferences are fields of `PATCH /me`: `notify_off` (kinds turned off everywhere), `notify_push_off` (no device pop-up), `notify_email_off` (left out of the email summary), `email_digest` (`off` until the person turns it on, `daily`, `weekly`) `pause_minutes` (pause pop-ups and emails for up to 30 days; `0` resumes), `notify_from` (`everyone` or `following`: whose likes, comments, reposts, quotes, mentions, tags and follows pop up) and `quiet_hours` (`{on, from, to, zone}`: no pop-ups between these minutes of the day in that time zone; `{on: false}` turns it off). `GET /me` returns the last as `quiet_from`, `quiet_to` and `quiet_zone`. The pause and quiet hours hold back message alerts too, but not calls. People you muted never pop up. Privacy adds `mention_policy` (`everyone`, `following`, `none`: whose @mentions notify you) and `show_in_suggestions`.

The email summary also names people you follow who posted since your last visit, once you've been away a day. Leave `post` out of it with `notify_email_off`. These stop about 60 days after your last visit. Every summary has a link, and the headers mail apps use for their own Unsubscribe button, that turn summaries off without signing in.

A live `{"type": "notification"}` event arrives on the WebSocket when a new one is created.

## Ads, reports and admin

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/ads/{id}/impression`, `/ads/{id}/click` | Both count once per session |
| POST | `/reports` | `{target_type: post/comment/story/series/user/message, target_id, reason, details?, message_key?, shared_text?, media_id?, context?}`. `context`: up to 5 messages from just before a reported one, `[{id, message_key?}]`. For encrypted messages, `message_key` is that one message's own key (base64), which lets the server prove what it says. `shared_text` and `media_id` (an uploaded readable copy) are for when there is no key |
| | Who | Moderators (`role: moderator`) can use reports, appeals, posts, AI disputes, `decide` and their part of `/admin/pulse`. Everything else under `/admin` is for admins. What's about a moderator themselves isn't in their lists or counts, and deciding it answers 403 |
| GET | `/admin/stats` | Totals and 14-day sign-up and post series |
| GET / PATCH | `/admin/users`, `/admin/users/{id}` | PATCH `{status?: active/banned, role?: user/moderator/admin, note?}`; GET supports `?q=&status=active/suspended/banned&role=&offset=` |
| POST | `/admin/users/{id}/decide` | `{action: warn/suspend/lift/ban, days?, reason?, message?, note?}`. `days` is 1 to 30 for a suspension. The person reads `reason` and `message`; `note` is for the audit log. Moderators can do all but `ban` |
| POST | `/admin/users/bulk` | `{ids, action: ban/unban/logout, note?}`, up to 100 accounts. Each is handled on its own: `{done: [id], failed: [{id, error}]}` |
| GET | `/admin/reports?status=&type=&reason=&sort=&offset=` | One row for each reported thing, 30 a page, with everyone's `reports`, the `owner` and how often they were `actioned`, and `target_state`. `sort`: `most` reported or `oldest` first, otherwise newest. Open ones for `minor_safety` (harm to someone under 18) always come first. `preview` has the words as they are now and `earlier` what they were when reported, if they changed. `files` are all its photos, videos and sounds (`[{type, url, thumb_url}]`), `audience` says who could see it (`close_friends`, `hidden`, `adults_only`), and `can_open` whether its page opens for you. Encrypted messages have `evidence` and `proof` (`verified`, `unproven` or `mismatch`, see SECURITY.md) |
| POST | `/admin/reports/{id}/resolve` | `{action: dismiss/adults_only/remove/warn/suspend/ban/reopen/undo, days?, reason?, message?, note?}`, as for `decide`. All but `dismiss`, `adults_only` and `reopen` take the content down and tell its owner. `undo` takes back `remove` (not for messages) or `adults_only` and reopens the report, when the row has `can_undo`. `adults_only` is for posts: it hides them from under-18s and visitors, and tells the owner, who can appeal. `reason` is the most reported one when left out. Settles every open report about the same thing. 409 if someone already settled it. `reopen` puts reports back in the queue, but doesn't restore content or lift a ban |
| GET | `/admin/appeals?status=&offset=` | Waiting ones, longest first, or `status=answered` |
| POST | `/admin/appeals/{id}` | `{outcome: upheld/reversed, answer?}`. `reversed` puts the content back (except messages) and ends the suspension or ban. Only admins answer appeals against a ban |
| GET | `/me/decisions` | What moderators decided about you. `POST /me/decisions/seen` marks them read |
| POST | `/me/decisions/{id}/appeal` | `{text}`, once for each decision, within 180 days |
| GET / POST | `/appeals/{key}` | The same for someone who is banned. Logging in with the right password answers 403 with `{appeal: key}` |
| POST | `/admin/reports/bulk` | The same actions for up to 100 `ids`. Answers like `/admin/users/bulk` |
| POST | `/admin/posts/{id}/remove`, `/admin/posts/{id}/restore` | `restore` answers 403 for a post its author deleted |
| GET | `/admin/overview` | Posts by kind, sign-in methods, today's engagement, top creators, test-account count |
| GET | `/admin/users/{id}/detail` | Everything about one account: counts, sessions, recent posts, admin history |
| POST | `/admin/users/{id}/clear-birthday` | For a mistyped birthday or country: unlocks the account and asks again |
| POST | `/admin/users/{id}/logout`, `/admin/users/{id}/delete` | Sign out everywhere; delete (not admins) |
| GET | `/admin/posts?q=&kind=&status=&reported=&offset=` | Content browser. Never drafts, deleted ones included. Posts by private accounts, and ones their author deleted, only once they were reported |
| GET / PATCH | `/admin/site` | `{announcement?, signups_open?}` |
| GET / POST | `/admin/cleanup` | Preview, then delete accounts with @test.com emails (admins kept) |
| GET / POST | `/admin/samples` | Progress and counts of sample content; POST starts adding a batch (sample accounts, photos, long videos, shorts, words) in the background |
| GET | `/admin/actions` | Audit log |
| GET / POST | `/admin/ads` · PATCH / DELETE `/admin/ads/{id}` | |
| GET | `/health` | Database and Redis check |

Metrics for Prometheus are served on a separate port (9100) at `/metrics`, not through `/api`.

## Blocking and muting

| Method | Path | Notes |
|---|---|---|
| POST / DELETE | `/users/{username}/block` | Block or unblock. Blocking removes follows both ways and the notifications between you, and hides what you two wrote under each other's posts from everyone. Unblocking brings those comments back. |
| POST / DELETE | `/users/{username}/mute` | Mute or unmute. Muted accounts' posts, reposts and stories leave your feed, tray, reels, explore, tag pages and search. Their name can still be found. |
| GET | `/me/blocked` | People you've blocked. |
| GET | `/me/muted` | People you've muted. |

A block works both ways: neither person can see the other's profile, posts, stories or comments, find them in search or suggestions, follow them, or message them in a one-to-one chat. To the blocked person the blocker's profile returns 404. `GET /users/{username}` now also returns `blocked` and `muted`.

## Message reactions and replies

| Method | Path | Notes |
|---|---|---|
| PUT | `/messages/{id}/reaction` | `{emoji}`, any single emoji (story reactions too). Replaces your earlier reaction on that message. |
| DELETE | `/messages/{id}/reaction` | Removes your reaction. |

Send `reply_to` (a message id from the same chat) with any message to quote it. Every message now carries `reply_to` (`{id, sender, kind, body, deleted, encrypted, edited_at}`) and `reactions` (`[{user_id, username, emoji}]`, or sealed, see above). A new WebSocket event `reaction` carries `{conversation_id, message_id, reactions}`.

## Drafts and pinned posts

| Method | Path | Notes |
|---|---|---|
| POST | `/posts` with `"draft": true` | Saves without publishing (up to 50 drafts). Only the author can open it; it can't be liked, commented on, shared or saved. Tags and mentions notify nobody yet. |
| PATCH | `/posts/{id}` | Works on drafts too. |
| POST | `/posts/{id}/publish` | Publishes a draft, dated now, and sends tag and mention notifications. |
| GET | `/me/drafts` | Your drafts: scheduled ones first, the next to go out on top, then the last edited. |
| POST | `/posts` with `"publish_at"` | Saves a draft that goes out by itself at that time (up to a year ahead), within about 10 seconds. It's dated then, and tags and mentions notify then. If its author is suspended at that moment, it stays a plain draft. |
| POST / DELETE | `/posts/{id}/schedule` | `{publish_at}`: pick or change a draft's time. DELETE keeps it as a plain draft. |
| POST / DELETE | `/posts/{id}/pin` | Pin or unpin one of your posts. Up to 3 posts and, separately, up to 3 reels. |
| GET | `/users/{username}/pinned?tab=posts\|reels` | Pinned posts (default) or pinned reels, newest pin first. The profile "posts" and "reels" tabs leave them out so they aren't shown twice. |
| POST / DELETE | `/posts/{id}/home` | Reels only. DELETE keeps the reel off the home feed (yours, your followers' and reposts of it); POST puts it back. It stays on your Reels tab and in Reels either way. |

Posts now carry `draft`, `pinned` and `hidden_from_home`, and `publish_at` while they're scheduled.

## Your numbers

| Method | Path | Notes |
|---|---|---|
| POST | `/views` | `{seen: [post ids], finished: [post ids]}`, up to 100 together: posts that were on screen, and videos watched to the end. Posts the person can't see and their own are left out. |
| GET | `/me/numbers?days=7\|28\|90` | Your posts in that time: `views`, `likes`, `comments`, `followers` (new ones), views for each of the `days`, and your most viewed `posts`. |
| GET | `/posts/{id}/numbers` | Your own post since it was posted: `views`, `finished`, `likes`, `comments`, `reposts`, `shares`, `saves`, and `days` (the last 28 at most). |

A view is one signed-in person on one day (UTC). Only counts are kept, and nothing tells who viewed. `counting_since` is
the day this server began counting. Totals follow within about 10 seconds and are estimates: exact while small, within about 1% for large ones.

## Series

Long videos that belong together, in order. A video is in one series at most.

| Method | Path | Notes |
|---|---|---|
| POST | `/series` | `{title, description?}`. Up to 100 each. |
| GET | `/series/{id}` | `{series, author, posts}`, the videos in order. An empty series is only there for its author. |
| PATCH | `/series/{id}` | `{title?, description?, post_ids?}`. `post_ids` is the new order; videos left out leave the series. |
| DELETE | `/series/{id}` | The videos stay. |
| GET | `/users/{username}/series` | Last changed first, with `count` and `cover_url`. |
| GET | `/posts/{id}/series` | `{series, posts}` of the series a video is in, or `null`. |
| POST | `/posts/{id}/series` | `{series_id}` adds your video at the end (`null` takes it out). `POST /posts` takes `series_id` too. |

## Vouched humans

| Method | Path | Notes |
|---|---|---|
| POST / DELETE | `/users/{username}/vouch` | `{note}` (optional, up to 140 characters). Only vouched members and admins can vouch, only for someone they follow or who follows them, and at most 10 times a week. Three vouches from vouched members give the badge; withdrawing one can take it away. |
| GET | `/users/{username}/vouches` | Who vouches, with their notes. |
| POST / DELETE | `/admin/users/{id}/vouched` | Admins grant or remove a badge (to seed the first vouched members). |

User summaries now carry `vouched`. Profiles also carry `vouch_count`, `vouched_by_me` and `can_vouch`. A `vouch` notification tells people when someone vouches for them.

## Badges

Badges show beside names. User summaries and profiles carry `badges`, a list in display order:
`creator` (Verified creator: creators, celebrities and public figures), `brand` (Verified brand: companies and
organizations), `vouched` (Vouched human), `human` (says so themselves, checked by nobody, so the app only shows it on their profile; hidden once vouched) and `beta`.
An account holds at most one of `creator` and `brand`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/badges/me` | `{badges, human, verified_kind, request}`: your badges and your latest creator or brand request. |
| POST | `/badges/human` | One click to the Human badge. |
| POST | `/badges/requests` | `{kind: "creator" \| "brand", legal_name, category?, links: [1-5], note?}`. One open request at a time; reviewed by hand. |
| DELETE | `/badges/requests/mine` | Withdraw your open request. |
| GET | `/admin/badges` | Counts per badge, requests waiting, and `beta_on`. |
| GET | `/admin/badges/requests?status=pending\|approved\|rejected\|all` | The review queue, oldest first, with the applicant and their followers, posts and email. |
| POST | `/admin/badges/requests/{id}/review` | `{approve, note?}`. The note is shown to the applicant when declined. |
| GET | `/admin/badges/holders?badge=&q=` | Who has a badge. |
| POST / DELETE | `/admin/users/{id}/badges/{creator\|brand\|human\|beta}` | Give or take away a badge directly. |
| POST | `/admin/badges/beta` | `{enabled}`. While on, new accounts get the Beta badge and Beta badges show; off hides them all and stops new ones. |
| POST | `/admin/badges/beta/everyone` | Give the Beta badge to every account that doesn't have it. |

## Community AI flags

| Method | Path | Notes |
|---|---|---|
| POST / DELETE | `/posts/{id}/ai-flag` | `{reason}`: image, video, text, deepfake or other. Not on your own posts. Three counted flags mark the post `disputed` (more on popular posts). A flag counts when its author is vouched for, or has had a confirmed account for 14 days, and isn't often overruled. `ai_flag_count` is the counted ones. Refused once a moderator cleared the post. |
| POST | `/posts/{id}/ai-response` | `{note}`: the creator explains how they made it (up to 600 characters). |
| GET | `/admin/ai-disputes` | Disputed posts with flag counts by reason. |
| POST | `/admin/posts/{id}/ai-verdict` | `{verdict: "human" \| "ai", note}`. Human marks the post `cleared` for good; ai removes it. Both go in the audit log. |

The author gets an `ai_disputed` notification when their post is marked, and `ai_cleared` when a moderator finds no sign of AI.
In both, `actor` is the author, so nobody learns who flagged it. Changing the words of a cleared words post undoes the check.

Posts now carry `ai_status` (none, disputed, cleared), `ai_response`, `ai_flag_count` and `ai_flagged`.

## Shot on Human

| Method | Path | Notes |
|---|---|---|
| POST | `/capture/ticket` | The in-app camera asks for this right before the shutter fires. Returns `{ticket, expires_in: 90}`. |
| POST | `/media` | Send the ticket in a `capture` form field alongside the photo. It works once, only for the person it was issued to, and only for photos. The media comes back with `captured_live: true`. |

Media now carries `captured_live`. A post whose photos were all shot live carries `shot_on_human: true`.

## What a file says about AI

Media carries `ai_label`: `generated` (the file says AI made it), `edited` (it says AI changed part of it) or empty
(it doesn't say, which proves nothing). The worker reads it from the IPTC digital source type (in XMP or Content
Credentials) and from Stable Diffusion settings, before that is all taken out. Posts, process steps, stories and
comments refuse `generated` media with a 400, and so do profile photos, stickers, video covers and highlight covers;
messages, reports and support tickets take it. A video whose cover was `edited` counts as `edited` until it gets another cover. `POST /media` accepts
`ai_label` before `file`, for a label the app found before it made the photo smaller. It can add a label, never remove one.


This raises the bar rather than proving anything: someone could still point the camera at a screen. It does stop the easy case of uploading an edited or generated file and calling it a live shot.

## Process posts

`POST /posts` takes `process: [{media_id, note}]`, up to 8 steps of your own uploads (photos or videos), oldest first, notes up to 120 characters. Posts carry `process: [{media, note}]` in the same order.

## Credits

`POST /posts` takes `credits: [{username, role}]`: up to 10 people who made the post with you, each with a role of up to 40 characters. Each person gets a `credit` notification and must accept before their name shows to anyone else.

| Method | Path | Notes |
|---|---|---|
| POST | `/posts/{id}/credit` | Accept a credit you were given. The author gets a `credit_accept` notification. |
| DELETE | `/posts/{id}/credit` | Turn a credit down, or take your name off later. |
| GET | `/users/{username}/posts?tab=credited` | Posts the person accepted a credit on. |

Posts carry `credits: [{user, role, pending}]`. Pending credits are only shown to the author and the person asked. The person asked also gets `credit_request` (the role).

## Slow comments

`POST /posts` and `PATCH /posts/{id}` take `comment_cooldown`: 0 (off), 60, 300, 1800 or 3600 seconds. Each person can then comment once per cooldown on that post; earlier tries get 429 with how long to wait. The author is never slowed. Posts carry `comment_cooldown`.

## Stickers

| Method | Path | Notes |
|---|---|---|
| GET | `/stickers?scope=mine\|all&q=&offset=` | `mine` is stickers you made or kept; `all` is everyone's, most used first |
| POST | `/stickers` | Multipart `file` (image, up to 8 MB) and optional `name`. Cut to a transparent PNG up to 384px. 300 per person. |
| DELETE | `/stickers/{id}` | Your own (or any, for admins) |
| POST / DELETE | `/stickers/{id}/save` | Keep or drop someone else's sticker in your tray |

## Discovery

| Method | Path | Notes |
|---|---|---|
| GET | `/tags/trending` | Top 8 tags from the last 7 days |
| GET | `/explore` | With no `type`, mixes videos, shorts, photos and words in equal turns |
| GET | `/search/users?q=` | Each result adds `bio`, `followers_count`, `follow_status`, `follows_you`, `mutual_count`, and `similar` when no name fits and this one is only close |

## Profile and site extras

- `PATCH /me` accepts `language`: `en`, `ms`, or `""` to follow the device, and `device_language`: `en` or `ms`, what the device uses, which the app sends so that the server knows it. Emails and device notifications follow them. Before there is an account, they follow the `Accept-Language` of the request. Error messages are always in English; the app translates them ([LANGUAGES.md](LANGUAGES.md)).
- `PATCH /me` accepts `gender`: `""`, `female`, `male`, `nonbinary`, `other` or `prefer_not`. Only you see it.
- Site setting `auto_follow` (admin `PATCH /admin/site`) names an account every new sign-up follows. `POST /admin/auto-follow/apply` makes every existing account follow it.
- `GET /admin/overview` adds `reports_by_reason`, `top_tags`, `messages_by_day`, `active_by_day`, `media_by_type`, `direct_chats`, `group_chats`, `stickers`, `stories_24h`, `database_size` and `recent_signups`.

## Typed by hand

Words posts written in the app carry a keystroke log so the server can check them and people can watch them being written.

- `POST /posts` (kind `text`) accepts `writing`: a list of `[ms since start, position, chars deleted, text inserted, pasted 0/1]`, positions in Unicode code points. The server replays it from an empty box. If it doesn't produce the caption exactly it is dropped (the post still goes up, unmarked).
- The post is `typed_live` when no more than 5% (at least 20 characters) was pasted or inserted in chunks over 30 characters, and it took at least 40 ms per character. Posts return `typed_live` and `writing` (a summary: `ms`, `typed`, `pasted`, `edits`, `events`).
- Changing the words with `PATCH /posts/{id}` removes the mark and the log.

| Method | Path | Notes |
|---|---|---|
| GET | `/posts/{id}/writing` | `{summary, events}` for the replay. 404 when the post has none. |

## Polls

- `POST /posts` (kind `text`) accepts `poll: {options: [2 to 4 strings, up to 60 chars, all different], hours: 1 | 24 | 72 | 168}`.
- Posts return `poll: {options: [{text, votes}], total, closes_at, closed, voted, results_visible}`. `votes` is `null` until the viewer votes, the poll closes, or for the author.

| Method | Path | Notes |
|---|---|---|
| POST | `/posts/{id}/vote` | `{choice}` (index). One vote each, final. Returns the post. |

## Descriptions (alt text)

- `POST /posts` accepts `alt`: one string per item in `media_ids` (up to 500 chars each). `PATCH /posts/{id}` accepts `alt` to change them.
- Each item in `media` returns `alt`.

## Daily prompt

One question for everyone each UTC day. Admins can write any future day's prompt; other days come from a built-in list.

- `POST /posts` accepts `answer_prompt: true`. Words must be `typed_live`; photo posts must be all Shot on Human. No drafts, one answer per person per day. Answers return `prompt: {day, text}`.

| Method | Path | Notes |
|---|---|---|
| GET | `/prompt/today` | `day`, `text`, `answered`, `my_post_id`, `answer_count`, `streak` (days in a row), `total_answers`, `ends_at` |
| GET | `/prompt/days` | The last 14 days: `day`, `text`, `answer_count`, `answered` |
| GET | `/prompt/{day}/answers?cursor=` | Today's are `locked` (no `items`) until you answer. Past days are open. |
| GET | `/admin/prompts` | Admin: the next 14 days with `custom` |
| PUT / DELETE | `/admin/prompts/{day}` | Admin: `{text}` (up to 140 chars) for today or later, or go back to the built-in one |

## Met in person

Two people standing together swap a one-time code. It can't be done alone, so the count is a trust signal fake accounts can't farm.

| Method | Path | Notes |
|---|---|---|
| POST | `/me/meet-code` | `{code, expires_in: 300}`. Six letters and digits (no 0/O/1/I). A new code replaces your old one. |
| POST | `/meet` | `{code}` (case, spaces and dashes ignored). Works once. Returns `{user, new}`; the other person gets a `met` notification. 20 tries an hour. |
| GET | `/users/{username}/met` | People they've met, newest first. 403 for a private account you don't follow |

Profiles return `met_count` and `met_by_me`.

## Comments typed by hand

`POST /posts/{id}/comments` accepts `writing` (same format as words posts). Comments return `typed_live`.

## Quote posts

- `POST /posts` accepts `quote_of` (a post id). Posts from private accounts can't be quoted (except your own). The quoted author gets a `quote` notification.
- Posts return `quote_of`, `quoted` (the quoted post, one level deep; missing when it's gone or hidden from you) and `quote_count`.

| Method | Path | Notes |
|---|---|---|
| GET | `/posts/{id}/quotes` | Up to 50 posts quoting it, newest first |

## Trying again after a lost answer

A signed-in `POST` can carry `X-Request-Key`, a new UUID for each thing someone does. When the answer gets
lost on a bad connection, send the same request with the same key again: it's done once, and the later tries
get the first one's answer. Keys count per person and address, for two hours. A request that failed frees its
key. While the first try is still running, a second one waits up to 10 seconds for its answer and then
gets 503.

## Uploads

- The API streams each upload to the media worker as it arrives, so a 1 GB video never sits in memory.
- The web app sends files over 8 MB in pieces (`/uploads`). The pieces wait in object storage under `parts/` until they become one file; an upload left alone for a day is deleted.
- Photos and audio come back converted (`status: "ready"`). A video converts in the background: if it is
  not done within `wait` seconds, the answer is `status: "processing"` with `progress`, and `url` is empty.
  Ask `GET /media/{id}` (every second or two) until `status` is `ready` or `failed`.
- Only ready media can go into a post, story, comment or message; others are refused with a message saying
  the video is still processing or couldn't be processed.
- Send the camera's `capture` field before `file`, so the ticket is checked before the upload.
- Media items carry `variants`: smaller versions for slow connections, as
  `[{"height": 720, "url": ...}, {"height": 480, "url": ...}]`, largest first (only sizes below the
  original's). `height` is the "p" size, the short side. Every video gets 480p, one longer than 3 minutes
  720p too, and a photo gets one of at most 800 pixels wide or high. Empty when it's that small already, when
  a smaller one would hardly save anything, and for videos from before there were smaller versions. Photos
  from before get theirs in the background after an update (`api/src/media_small.rs`). Comments with a photo
  carry `variants` too.
- Videos are kept at up to 1080p on their short side.
- **Editing before posting.** The composer's photo editor (crop, turn, straighten, flip, filters, light, text) works in
  the browser and uploads the result as a normal photo. The video editor trims, turns, crops, mutes and writes on the server with
  `POST /media/{id}/edit`, which starts from the full-quality file as it was uploaded when the worker still has
  it (kept `KEEP_ORIGINALS_HOURS`, default 6) and from the converted copy otherwise. The cover is a frame the
  app takes from the video, or the person's own picture, sent to `POST /media/{id}/cover`. Without one, the
  worker picks a frame as before.



## Support tickets

Members write to the team; replies arrive as `support_reply` and `support_status` notifications (with a `ticket` object) and as live `{ "type": "support", "ticket": id }` events.

| Method | Path | Notes |
| --- | --- | --- |
| GET, POST | `/support/tickets` | Your tickets; open one with `subject`, `category` (`account`, `login`, `bug`, `safety`, `content`, `appeal`, `feedback`, `other`), `body`, optional `media_id` (a photo) and `context`. |
| GET | `/support/tickets/{id}` | The ticket and its messages (internal notes are never included). |
| POST | `/support/tickets/{id}/messages` | Reply (`body`, optional `media_id`). Reopens a solved ticket. Closed tickets refuse replies. |
| POST | `/support/tickets/{id}/resolve` | "It's solved". |
| POST | `/support/tickets/{id}/feedback` | `{ "helpful": bool }` once solved. |
| POST | `/support/guest` | No sign-in: `email`, `name`, `subject`, `category`, `body`. Emails a private link (`dev_link` in test mode). |
| GET, POST | `/support/guest/{id}?key=` / `/support/guest/{id}/messages?key=` | Read and reply through the private link. Each email from the team carries a new link and the older ones stop working. |

Admins: `GET /admin/support?status=active|open|pending|resolved|closed|all&q=&assignee=me|none&priority=&category=`, `GET /admin/support/stats`, `GET, PATCH /admin/support/{id}` (`status`, `priority`, `category`, `assignee`), `POST /admin/support/{id}/messages` (`body`, `internal`, `status` to leave it in, default `pending`), and saved replies at `GET, POST /admin/support/replies` and `DELETE /admin/support/replies/{id}` (`{name}` is filled in with the person's name). Resolved tickets close themselves after 14 days.

## Help hub

Public, no sign-in: `GET /help` (sections, articles, FAQs, in the language of `Accept-Language` where translated), `GET /help/search?q=` (full text plus typo-tolerant titles; `log=true` records the search for the team), `GET /help/articles/{slug}`, `POST /help/articles/{slug}/feedback` with `{ "helpful": bool }`.

Admins: `GET, POST /admin/help`, `PATCH, DELETE /admin/help/{id}` and `GET /admin/help/insights` (top searches and searches that found nothing, last 30 days). Article bodies are plain text with `## ` headings, `- ` bullets, `**bold**` and `[links](/path)`.

## Push notifications (browsers and iPhone)

Standard Web Push, with nothing to set up: the server makes its signing key on the first start and keeps it in the database (`web_push_key`). On iPhones and iPads this only works once Human is on the Home Screen. The same events are pushed as to the Android app, encrypted for the one browser; message pushes say who wrote, never what.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/push/web` | `{key}`: the server's public key, for `pushManager.subscribe()`. No login needed. |
| POST | `/push/web` | `{endpoint, keys: {p256dh, auth}}`, as in `PushSubscription.toJSON()`. Ties the browser to the current session; signing that session out stops its pushes. Only the push services of Apple, Google, Mozilla and Microsoft are accepted. |
| DELETE | `/push/web` | `{endpoint}`. Forgets a browser. |

The service worker gets `{title, body, url, tag}`.

## Push notifications (Android app)

Sent through Firebase Cloud Messaging when the server has a service account (see [Android](ANDROID.md#turn-on-push-notifications)). Notifications the person wants on a device (see [Notifications](#notifications)), chat messages (except in chats they muted, or while they paused notifications or have quiet hours) and every incoming call are pushed to the person's phones. Message pushes say who wrote, never what.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/push/status` | `{enabled}`: whether this server can send pushes. No login needed. |
| POST | `/push/devices` | `{token, platform, rings, replies}` (`android`, `ios` or `web`; default `android`). `rings: true` means the app shows incoming calls itself: it gets them as data (`type: "call"`, then `type: "call_over"`) instead of as a notification. `replies: true` means the same for new messages (`type: "message"`), which can then be answered from the notification. Ties the phone's Firebase token to the current session; signing that session out stops its pushes. Calling again refreshes it. |
| DELETE | `/push/devices/{token}` | Forgets a phone. |
| POST | `/calls/decline` | `{ticket}`: declines from the phone's ringing screen while the app is closed. The one-time ticket comes with the ring and lasts a minute. No login needed. |

Each push carries `data.url`, the in-app path to open (`/p/{id}`, `/{username}`, `/messages/{id}`, `/support/{id}` or `/activity`).
