# Human (working name)

A social network where everything is made by a person. Alongside the usual posts, reels,
stories, comments, messages, explore and admin tools, it has features built around that idea:
vouched-human badges, community AI flags, a "Shot on Human" camera stamp, process posts that
show how a piece was made, credits for collaborators, slow comments, and a calm chronological
feed with a paper-and-ink look.

| Part | Tech | Folder |
| --- | --- | --- |
| API: accounts, posts, feeds, chat, admin | Rust, Axum, Postgres, Redis | `api/` |
| Media worker: photo, video and audio conversion | Python, FastAPI, Pillow, ffmpeg | `worker/` |
| Web app | React, Vite | `web/` |
| Android app | Capacitor shell around the web app | `web/android/` |
| File storage (S3-compatible) | SeaweedFS | `storage/` |
| Web server and security headers | nginx | `web/nginx.conf` |

More detail: [architecture](docs/ARCHITECTURE.md), [API reference](docs/API.md),
[putting it on the internet](docs/LAUNCH.md), [running it for real](docs/OPERATIONS.md),
[languages](docs/LANGUAGES.md).

## Run it

You need Docker Desktop running.

```bash
cd path/to/no-ai-social
copy .env.example .env        # Windows (macOS/Linux: cp .env.example .env)
docker compose up --build
```

The first build takes 5 to 15 minutes, mostly compiling the Rust API. Later starts take seconds.
Open **http://localhost:8080** when the log shows `web` as healthy (or run
`docker compose up --build --wait` to get your prompt back once everything is up).

Stop with `Ctrl+C` or `docker compose down`. Data stays in Docker volumes; `docker compose down -v` wipes it.

### On Windows: double-click instead

- **setup.bat** the first time: checks Docker, starts Docker Desktop if needed, creates `.env`, builds and starts everything, then opens the app.
- **start.bat** to start it (opens http://localhost:8080 when it's ready).
- **stop.bat** to stop it. Your data is kept.
- **update.bat** to get the newest version. It saves a backup first: see [below](#update-to-the-newest-version).
- **backup.bat** to save a copy of everything, and **restore.bat** to bring one back: see [below](#back-up-and-restore).
- **phone.bat** shows the address to type in the Android app.

### Update to the newest version

Accounts, posts, messages, photos and videos stay. The database is changed to fit the new version by
itself when it starts, and people stay signed in.

**On Windows**, with the app running (start.bat), double-click **update.bat**. It saves a backup, downloads the
newest version, then builds and starts it, which takes 5 to 15 minutes.

If your folder has no update.bat, it's from before 28 December 2026. Get it like this, once:

1. Open the folder in File Explorer, click the address bar, type `cmd` and press Enter. A black window opens.
2. Type `git pull` and press Enter. When it's done, close the window and double-click **update.bat**.
3. If it said `not a git repository` or `'git' is not recognized`, download the app again instead: on
   [the project's page](https://github.com/haoyetlaw/no-ai-social), choose **Code > Download ZIP** and
   extract it to a new folder. Copy the file `.env` from the old folder to the new one, and the `backups` folder and
   anything in `secrets` if you have them. In the new folder, double-click **backup.bat**, then **setup.bat**.
   Your data is kept by Docker, not in the folder, so it's there in the new one too. From then on, use only the new folder.

**On macOS or Linux**, with the app running:

```bash
git pull && scripts/backup.sh && docker compose up -d --build --wait
```

If something goes wrong, the backup from just before is in the `backups` folder. On a public server, use
`scripts/update.sh` instead: see the [launch guide](docs/LAUNCH.md#later).

### Back up and restore

**backup.bat** saves accounts, posts, messages, photos and videos to the `backups` folder, and checks that the copy
can be opened. **restore.bat** lists your backups and brings back the one you pick; the app is away for a minute.
On macOS and Linux they are `scripts/backup.sh` and `scripts/restore.sh`.

- Now and then, copy the `backups` folder and the file `.env` to a USB stick or another computer. Keep them
  private: they hold everyone's data.
- **To move to another computer**, run setup.bat there, copy the `backups` folder into its folder, and run restore.bat.
- End-to-end encrypted messages come back too, but only browsers that could already read them can open them. For any
  other browser, first save a recovery code in the app: **Messages > Turn on message backup**.
- These delete everything except the `backups` folder: `docker compose down -v`, and **Clean / Purge data**,
  **Reset to factory defaults** or uninstalling in Docker Desktop.

### On your Android phone

There's an Android app with phone notifications, the phone's camera and Android's share sheet.
Every change on `main` publishes a fresh APK at
[Releases > android-latest](https://github.com/haoyetlaw/no-ai-social/releases/tag/android-latest):
open that page on your phone, tap **Human.apk**, and install. Step-by-step help, push notification
setup and build instructions: [docs/ANDROID.md](docs/ANDROID.md).

### On your iPhone or iPad

Open the site in Safari, tap **Share**, then **Add to Home Screen**. It opens full screen with its own
icon and can send notifications. The site has to be on `https://`. Details and a checklist for trying
it on a real phone: [docs/IPHONE.md](docs/IPHONE.md).

### Make yourself an admin

Put your email in `.env` as `ADMIN_EMAILS=you@example.com` and restart (`docker compose up -d`)
and sign up with that email (or sign in with Google using it). You become an admin once the email
is confirmed: open the link in the confirmation email, or in test mode the **Send link** button in
the bar at the top of the app, then **open the link**. The **Admin** link then appears at the bottom of the menu. Accounts
that were already admins stay admins.

### Test mode

With `DEV_MODE=true` (the default in `.env.example`):

- **Phone sign-up:** no SMS is sent. The 6-digit code appears on screen.
- **Google sign-up:** without a `GOOGLE_CLIENT_ID`, you type any email and the app pretends Google confirmed it.
- **Email:** without `SMTP_HOST`, nothing is sent. Confirmation and password reset links appear on screen (and in Admin > Site > Email).
- Rate limits are relaxed.

Anyone could log in as anyone in test mode. Set `DEV_MODE=false` on a real server
(the app then also refuses to start with the sample secrets).

### Sample content

To get plenty to scroll and watch, open **Admin > Site > Settings > Sample content** and tap **Add sample content**
(it works from a phone too). It adds 8 sample accounts, which you follow, and 48 posts: 20 photo posts
(some carousels), 8 long videos (one over 3 minutes, so the quality menu shows), 12 shorts and 8 words posts,
with likes and comments, spread over the last two days. Each tap adds another batch. The pictures and videos are
drawn by the media worker, so nothing is downloaded; a batch takes a few minutes. "Delete test accounts" on the
same tab removes all of it.

## What's in it

- **Your language:** English, Malay, Indonesian and Simplified Chinese, following the device or picked in Settings, with dates and numbers to match. [Adding another](docs/LANGUAGES.md) takes one file of translations.
- **Accounts:** sign up with email, Google or phone. Public or private accounts with follow requests. Email addresses are confirmed by a link, and **Forgot password?** emails a one-time reset link. Setting up real Google sign-in and email takes about 20 minutes: see [Operations](docs/OPERATIONS.md#set-up-google-sign-in).
- **Settings:** edit profile (website, pronouns), change username, email, phone and password, choose who can message, comment on and tag you, hide like counts, turn notification kinds off, see and sign out devices, download your data, and delete your account.
- **Posts:** photo, carousel (up to 10 photos or videos), short (video up to 3 minutes), long video (up to 1 hour, with a title, YouTube-style watch page and Up next), or just words. Captions with #tags, tag people, turn comments off, edit, delete. Before posting, a photo editor (crop and shape, rotate, straighten, flip, filters, brightness, contrast, warmth and more) and a video editor (trim, crop to 16:9, 9:16, square or 4:5, and a cover from any frame or your own picture). No AI effects.
- **Watching:** hold a video down for double speed, double-tap a side to skip (keep tapping to go further), and tap a time like 1:05 in a description or comment to jump there. Videos go on where you left them, Shorts keeps your place when you come back, the lock screen and headphones control long videos, and full screen turns an Android phone sideways. Going on to the next video can be turned off.
- **Stories:** photos, videos up to a minute or just words on a colored background, for 24 hours, with viewers. Post up to 10 at once, for everyone or only for your **close friends**. Tap to move, hold to pause, reply or react and it lands in your chat. Someone with a story has a ring around their profile photo. Old stories stay in your archive, and **highlights** keep up to 150 each, in the order and with the cover you pick.
- **Feeds:** home (people you follow, plus their reposts, with "Suggested for you"), reels tab, explore, tag pages. Home, Explore and Search mix videos, shorts, photos and words, with chips to pick one kind. Every post page keeps going below: more from the same person (or tag, or search), then everyone else.
- **Create:** one studio for Post, Video, Short, Words and Story, with drag-and-drop, a live preview, and a Threads-style composer for words.
- **Uploads:** drag, drop or paste. Files are checked before they're sent (a 4-minute Short is caught right away), big photos shrink in the browser first, a dropped connection retries by itself, and each file shows how much is sent and how long is left. Long videos convert in the background with a progress bar while you write the title, get 720p and 480p versions for slow connections, and a failed upload has a Try again button.
- **Slow connections:** messages wait for a connection and go out by themselves, unsent words are kept, and smaller photos and videos are used on a slow line. Settings > Data use can always use less, or always full quality.
- **Engagement:** like, repost, save, share (copy link or send in chat), comments and replies with GIFs, photos and voice clips.
- **Profile:** photo (with a crop and zoom editor), name, username, bio, highlights, and tabs for posts, reels, reposts, tagged, credited, commented and (your own) saved and drafts.
- **Notifications:** likes, comments, replies, follows and follow requests, mentions, tags and reposts, with a live badge, Follow back and Confirm buttons.
- **Vouched humans:** three vouched members who know you vouch for you and you get a badge; admins seed the first ones. No ID upload needed.
- **Badges:** Verified creator (creators, celebrities and public figures) and Verified brand (companies), both applied for in Settings > Badges and reviewed by hand in Admin > People > Badges; a Human badge from one "Verify I'm human" click; and a Beta badge every new account gets while the beta switch is on. Admins can give or take away any badge.
- **Shot on Human:** photos taken with the in-app camera get a stamp. The server issues a one-time ticket right before the shutter, so an imported or edited file can't claim it.
- **Process posts:** add the sketches, drafts and work in progress behind a piece, and viewers step through how it was made.
- **Credits:** name the people who made a post with you, each with a role like "photography". They accept before their name shows, and accepted credits collect in a Credited tab on their profile.
- **Slow comments:** creators can let each person comment once every 1, 5, 30 or 60 minutes on a post, for fewer pile-ons and more thought-through replies.
- **Managing comments:** creators can pin a comment, hide one without deleting it, list words that hide new comments by themselves, and answer everyone from one page. Comments can be sorted, edited for 15 minutes and linked to.
- **Community AI flags:** flag a post as looking AI-made; after three flags everyone sees it as disputed, the creator can explain how they made it, and a moderator clears or removes it.
- **Daily prompt:** one question for everyone each day, like "The last thing you fixed". You answer with a live camera shot or words typed by hand, and only then see everyone else's answers, so nobody copies anybody. Keeps a streak, shows the last two weeks of prompts, and admins can write the upcoming ones. *Turned off for now:* set `dailyPrompt: true` in `web/src/lib/features.js` to bring it back.
- **Files that say AI made them are refused** in posts, stories, comments, profile photos, stickers and video covers, and ones edited with AI are marked. Only files that still carry their label are caught.
- **What we know about this post:** in every post's menu, what each mark shows and what it can't prove.
- **Typed by hand:** words posts written in the app record their keystrokes. The server replays them to check they produce the post, and if almost nothing was pasted and it was typed at a human pace, the post gets a Typed by hand mark. Anyone can tap it to watch the post being written, corrections and all.
- **Met in person:** when you're with someone, one of you shows a six-letter code and the other types it. It works once and only for five minutes, so profiles can show "Met in person by 12 people", a trust signal fake accounts can't farm.
- **Comments typed by hand** carry a small keyboard mark, using the same check as words posts.
- **Quote posts:** quote any public post with your own words. The quoted post shows inside yours, the original counts its quotes, and its author is told.
- **Polls:** words posts can ask a question with 2 to 4 choices for an hour up to a week. Results show once you've voted, so early numbers don't sway anyone.
- **Descriptions:** every photo and video can carry a description its poster wrote, for screen readers. Viewers tap ALT to read it. Never generated.
- **Subtitles:** creators type them while the video plays or upload an .srt or .vtt file, when they post or later. Every player has a CC button. Never generated.
- **Accessibility:** everything works with a keyboard and a screen reader. **Settings > Accessibility** has four text sizes, stronger contrast, less motion, and switches for videos that start by themselves and single-key shortcuts. They stay on the device and add to what the device itself asks for.
- **Calm by design:** the home feed is in plain time order and ends with "You're all caught up" after the last 3 days of posts; reels pause for a "take a breath" card every 20 videos; an optional daily time reminder lives in Settings.
- **Drafts and pinned posts:** save a post as a draft and publish it later; pin up to 3 posts to the top of your profile and up to 3 reels to the top of your Reels tab; take a reel off the home feed while keeping it on your Reels tab; edit a caption or turn comments off after posting.
- **Scheduled posts:** pick a day and time when you post, or for a draft, and it goes out by itself.
- **Your numbers:** views, likes, comments and new followers for your posts, and how many watched a video to the end. Only you see them. People are counted, never listed.
- **Series:** group long videos in the order to watch them. The watch page lists the parts and plays the next one.
- **Messages:** search your chats, filter to Unread or Groups, pin up to 5 chats, mute any for an hour, longer or for good, mark one as unread, and delete one for yourself. Unsent drafts show in the list, and a line marks where the new messages start. Messages from one person group together with time breaks between conversations, and you see Seen receipts, a live typing bubble, jumbo emoji, tappable links, a jump-to-latest button, and each chat's shared photos in Details. An empty chat offers a one-tap wave.
- **Explore:** a front page with crafts to browse by, a spotlight video, what's being talked about this week, shelves of shorts and people to know, then everything fresh.
- **End-to-end encrypted chats:** messages, photos, videos, voice messages, GIFs, stickers, shared posts and reactions are encrypted in your browser, in one-to-one chats and groups, so the server only stores scrambled data. Location details are removed from photos and videos first. Each chat shows what is and isn't encrypted, a safety number you can compare to rule out a swapped key, and a notice when someone adds a device. Settings lists your device keys so you can remove ones you don't recognise. Details and limits in [SECURITY.md](docs/SECURITY.md#end-to-end-encrypted-messages).
- **New phone or browser:** scan a code with the device you already use, tap Approve, and your older encrypted messages open on the new one. Nothing to type.
- **Message backup and search:** save a recovery code, and enter it on a new phone or browser to read your older messages. Search finds words in all your chats or in one. Both work without the server being able to read anything.
- **Group calls:** voice or video for up to 6 people in a group chat. It asks before it rings everyone, and people who miss it or say no can join later from the chat. See who is speaking or muted, turn your camera on or off at any time, shrink the call to read the chat, or move it to another device. Broken connections repair themselves. Muted groups and groups over 12 people don't ring.
- **Voice and video calls:** call from any one-to-one chat. Ringing follows you around the app and stops on your other tabs once you pick up, with mute, camera off, front/back camera on phones, a small floating window on desktop, reconnecting after a network blip, and missed and finished calls logged in the chat with a Call back button. Calls go browser to browser, through a TURN relay (coturn, included) when needed, and their setup is sealed with the same keys as messages.
- **Chat reactions and replies:** react to any message with any emoji (double-click for ❤️), reply to a specific message with a quote that jumps back to it, and see reactions arrive live. On a phone, swipe a message to reply.
- **Blocking and muting:** block someone to cut contact both ways (profile, posts, stories, comments, search, follows and chats); mute someone to hide their posts and stories without unfollowing. Both lists live in Settings.
- **Messages:** one-to-one and group chats (start a group from New group, pick people with a To: field). Text, the full emoji keyboard, stickers (make your own from any photo, or keep other people's) and GIFs behind one button, photos and videos that wait in a tray with a caption until you press send, a full-screen viewer with download, and voice messages with a live waveform, listen-back before sending and 1×/1.5×/2× playback. Live delivery, typing and read state, unsend, edit within 15 minutes, forward to other chats, and @ to pick someone in a group.
- **Admin dashboard:** a "needs attention" strip (open reports, AI disputes, failed uploads and emails, setup warnings) with counts on the tabs, which are grouped into Overview, Support, Moderation, People and Site; this week against last week, a **Security** tab that checks the setup (test mode, secrets, Google, email, HTTPS, admins), an **Email** tab with every email sent and a settings check, user filters for admins and unverified emails, "mark email verified" and "send password reset" for support, stats and charts (sign-ups, posts, active people and messages per day), reports by reason, top tags, uploaded files, chats, stickers, database size, newest accounts, posts by kind, sign-in methods, top creators, a report queue (one card for each reported thing, a check that reported encrypted messages are genuine, and dismiss, remove, warn, suspend or ban for one or many at once), appeals, moderators with fewer powers than admins, bulk ban and sign-out, emails about sign-ins from new devices, user search with a detail panel (sessions, recent posts, history, sign out everywhere, ban, delete), a content browser with remove and restore, a site-wide announcement banner, a sign-ups switch, test-account cleanup, ad management, and an audit log, and an auto-follow account that every new sign-up follows (with a button to apply it to everyone).
- **Ads:** each login gets its own pattern: the first ad appears 3 to 6 posts in (never first), then one every 20 to 50 posts or reels. Impressions count once per login.
- **Reporting:** anyone can report posts, comments, stories, messages or accounts, including "looks AI-generated".

- **Design:** soft paper colours with one green accent, Inter (IBM Plex Sans Arabic for Arabic script), Lucide icons, and in-app popups instead of browser alerts. Home has a side rail with suggestions, trending tags and long videos; Explore shows videos, shorts, photos and words in equal measure; Search shows people with bio, followers, mutuals and Follow back.
- **Profile basics:** gender is a private dropdown in Edit profile.

## Tests

| What | Command |
| --- | --- |
| API unit tests | `cd api && cargo test` |
| Worker tests (needs ffmpeg) | `cd worker && pip install -r requirements-dev.txt && pytest` |
| Web lint and build | `cd web && npm ci && npm run lint && npm run build` |
| Android APK (Node 24, Java 21, Android SDK) | `cd web && npx cap sync android && cd android && ./gradlew assembleDebug` |
| Accounts end-to-end (stack running) | `python scripts/smoke_test.py` |
| Everything else end-to-end (stack running, `DEV_MODE=true`, `ADMIN_EMAILS=admin@test.com`; it waits and retries if nginx rate-limits it) | `pip install websockets && python scripts/e2e_test.py` |
| Public-server setup, backup and restore (Linux, a fresh copy; deletes the stack's data) | see the top of `scripts/production_test.py` |
| The main flows in a real browser (same stack; the first time, also run `npx playwright install chromium`) | `cd web && npm ci && npm run e2e` |

GitHub Actions runs all of these on every push (`.github/workflows/ci.yml`).

## Develop without rebuilding containers

```bash
docker compose up -d db redis storage
# worker (needs ffmpeg installed)
cd worker && pip install -r requirements-dev.txt && S3_ENDPOINT=http://localhost:8333 S3_ACCESS_KEY=localkey S3_SECRET_KEY=localsecret uvicorn app.main:app --port 8001 --reload
# API (needs Rust from rustup.rs)
cd api && DEV_MODE=true cargo run
# web app with hot reload on http://localhost:5173
cd web && npm install && API_PROXY=http://localhost:8000 MEDIA_PROXY=http://localhost:8333 npm run dev
```

On Windows PowerShell, set variables with `$env:DEV_MODE="true"` on the line before the command.

## Not done yet

- Real SMS sending for phone sign-up (needs a provider such as Twilio).
- An App Store app for iPhone. For now iPhones install the web app from Safari: [docs/IPHONE.md](docs/IPHONE.md).
- Group calls with more than 6 people (they need a media server).
- "Shot on Human" raises the bar but is not proof: someone could photograph a screen. Signed camera
  metadata (C2PA) from native apps would make it much stronger.
- Community AI flags and vouching need real moderators and a first set of trusted members to seed badges.
