# Android app

The Android app is the Human web app in an Android shell (built with [Capacitor](https://capacitorjs.com)).
It opens your own Human server, so everything you can do on the website you can do in the app,
plus a few things only an app can do:

- **Notifications on your phone** for likes, comments, follows, mentions, new messages and calls, even
  when the app is closed. Message notifications only say who wrote, never what they wrote.
- **Reply from the notification**, without opening the app. The reply is encrypted like any other message.
- **Calls that ring like calls**: full screen on a locked phone, with Answer and Decline, and the
  microphone stays on when you leave the app during a call. Voice calls start at your ear; a button switches to the speaker or your headphones.
- **Share to Human** from other apps: photos, videos, links and text open a new post.
- **Uploads that continue** when you leave the app, with their progress in a notification. If the connection drops or the app closes, they go on where
  they stopped, and the post you were making is there again.
- **The phone's camera** for "Shot on Human" photos.
- **Android's share sheet** to send a post to WhatsApp, Messages and other apps.
- **The back button** closes whatever is open, then goes back a page.
- An app icon and a splash screen, and it follows your phone's light or dark mode.

## Why it's built this way

The app doesn't contain its own copy of the website. It loads the pages from your server, so:

- **Every change to the website is in the app right away.** You only install a new APK when the
  Android part itself changes (new permissions or native features), and it installs over the old one
  without signing you out.
- **There's one codebase.** Design, messaging, settings and every other improvement to the web app
  arrive in the app too, with no extra work.
- It's a normal APK you install yourself. Publishing to the Play Store needs a $25 developer account
  and a release key; see [Publishing to Google Play](#publishing-to-google-play) for when you're ready.

## Install it on your phone

### 1. Make sure your phone can reach Human

**At home, on the same Wi-Fi as the computer running Human** (the simplest):

1. Start Human on the computer (`start.bat`).
2. Double-click **`phone.bat`**. It shows the address to type in the app, such as `192.168.1.20:8080`.
3. If the app later says it can't reach Human, right-click `phone.bat`, choose
   **Run as administrator**, and answer **Y** to let Windows accept the connection. Your Wi-Fi must be
   set to **Private** in Windows (Settings > Network & internet > Wi-Fi > your network).

**From anywhere** (mobile data, other Wi-Fi): Human needs a public https address. Follow
the [launch guide](LAUNCH.md), or try it quickly with a
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/):
`cloudflared tunnel --url http://localhost:8080` prints an `https://….trycloudflare.com` address
to type in the app. With https, the in-app live camera, voice clips and calls work too
(Android only allows those on https; on a plain `http://192.168…` address the app uses your
phone's camera app for photos instead).

### 2. Download and install the app

1. On your Android phone, open
   **https://github.com/haoyetlaw/no-ai-social/releases/tag/android-latest** and sign in to GitHub
   if asked.
2. Tap **Human.apk**. Chrome may warn that the file can be harmful: tap **Download anyway**.
3. Open the downloaded file. Android asks to allow installs from Chrome the first time: tap
   **Settings**, turn on **Allow from this source**, go back, and tap **Install**.
4. If Google Play Protect asks to scan the app, tap **Scan app** or **Install anyway**. It warns about
   every app that isn't from the Play Store.

A new APK is published there every time a change lands on `main`. To update, do the same steps:
it installs over the old app and keeps you signed in. The app tells you when there's an update worth
installing.

### 3. Open the app

Type the server address from step 1 and tap **Connect**. The app remembers it. If the server is
ever unreachable, the app shows **Try again** and **Use a different address**.

On Android 17 and newer, the phone asks whether Human may reach devices on your network when the
address is one at home, such as `192.168.1.20`. Tap **Allow**, or the app can't connect.

Sign in with your email or phone number, or with Google. Google blocks its sign-in inside apps that
show web pages, so **Continue with Google** opens your phone's browser and brings you back to the app
when you're done. It uses the same `GOOGLE_CLIENT_ID` as the website, with nothing extra to set up,
but Google only allows it on an **https** address. On a home `http://192.168…` address, use your
email: if your account was made with Google, set a password first in Settings on the website.

## Calls and messages without Firebase

Without the setup below, the app can keep its own connection open: turn on **Settings >
Notifications > Stay connected in the background** and answer **Allow** when Android asks about
battery. Calls then ring and messages show up while Human is in the background, including on a locked
phone. It uses some battery, shows a small permanent notification, and stops when you swipe Human
away from the recent apps. Firebase has none of those limits.

## Turn on push notifications

Push notifications go through Google's free Firebase Cloud Messaging. Without this setup the app
works the same, just without notifications on your phone. It takes about 10 minutes, once.

1. Go to https://console.firebase.google.com, **Create a project** (for example "Human"). Analytics
   isn't needed.
2. In the project, click the **Android** icon to add an app. Package name: **`app.human.social`**.
   Click **Register app**, then **Download google-services.json**. Skip the remaining steps.
3. In GitHub, open the repository's **Settings > Secrets and variables > Actions > New repository
   secret**. Name: `GOOGLE_SERVICES_JSON`. Value: open `google-services.json` in Notepad, copy all of
   it and paste it. Save.
4. Back in Firebase, click the gear > **Project settings > Service accounts > Generate new private
   key**. Rename the downloaded file to **`firebase-service-account.json`** and put it in the
   `secrets` folder of your Human folder (next to `start.bat`). Keep it private: it lets anyone send
   notifications as your app.
5. Restart Human (`stop.bat`, then `start.bat`).
6. Build a new APK: on GitHub open **Actions > CI > Run workflow** (or wait for the next change on
   `main`), then install it from the release page as above.

Open the app and sign in: Android asks if Human may send notifications. Tap **Allow**. You can turn
them off for one phone in **Settings > Notifications**, and give messages, calls and activity
different sounds in Android's own settings for the app.

To check the server side, open `http://localhost:8000/api/push/status` on the computer. It says
`"enabled": true` when the service account was found.

## Pre-fill the server address (optional)

To save typing on every phone, in GitHub open **Settings > Secrets and variables > Actions >
Variables > New repository variable**, name it `HUMAN_SERVER_URL` and give it your address, such
as `https://human.example`. The next APK shows it on the first screen.

## Build it yourself

You need Node.js 24, Java 21 and the Android SDK (Android Studio installs the last two).

```bash
cd web
npm ci
npx cap sync android            # copies the first-launch screen and plugins into android/
cd android
./gradlew assembleRelease       # Windows: gradlew.bat assembleRelease
# The APK is at android/app/build/outputs/apk/release/app-release.apk
```

Or open `web/android` in Android Studio and press Run with your phone plugged in (turn on
**USB debugging** in Developer options first).

To debug the pages inside the app, install the debug build (`./gradlew assembleDebug`, or Run in
Android Studio) and open `chrome://inspect` in Chrome on your computer while the phone is plugged in.
The published app is the release build, which can't be inspected this way, so a computer the phone is
plugged into can't read your sign-in.

### Changing the app icon or splash screen

Replace the images in `web/assets/` (`icon-only.png`, `icon-foreground.png`,
`icon-background.png`, `splash.png`, `splash-dark.png`) and run:

```bash
cd web
npx @capacitor/assets generate --android
```

## How it fits together

| Part | Where |
| --- | --- |
| Capacitor settings (app id, colours, plugins) | `web/capacitor.config.json` |
| Android project | `web/android/` |
| First-launch and "can't reach" screen | `web/android-shell/index.html` |
| Opening the saved server, status bar colour | `web/android/app/src/main/java/app/human/social/` |
| Back button, notification taps, share, camera in the web app | `web/src/lib/native.js`, `web/src/components/NativeBridge.jsx` |
| Signing in with Google through the browser | `HumanAppPlugin.java`, `SignInSecret.java`, `web/src/pages/AppSignIn.jsx`, `api/src/routes/app_signin.rs` |
| Ringing, background calls and uploads, sharing into the app | `HumanPhonePlugin.java`, `Rings.java`, `RingActivity.java`, `KeepAliveService.java`, `web/src/lib/phone.js`, `web/src/components/PhoneCalls.jsx` |
| Tests on a virtual phone | `scripts/android_test.py`, `scripts/android_background_test.py`, job `android-phone` in CI |
| Push sending and device list | `api/src/push.rs`, table `push_devices` |
| APK build and release | `android` job in `.github/workflows/ci.yml` |

- On first launch the app shows the bundled screen in `web/android-shell/`. Once you connect, it
  restarts with your address as Capacitor's `server.url`, so the web app runs with the Capacitor
  bridge and can call native plugins. In a normal browser `web/src/lib/native.js` does nothing and
  the plugin code is never downloaded.
- **Continue with Google** opens `/app-signin` on your server in the phone's browser, with the hash of
  a secret the app just made. After Google confirms who you are, the server gives that page a
  one-time code, and the page opens the app with it. The app trades the code and its secret for a
  session. The code works once, for two minutes, and only together with the secret, so another app
  on the phone can't use it.
- Calls: while the app isn't on screen, the page asks `HumanPhonePlugin` to ring. With Firebase and the
  app closed, the server sends the call as a data push and `RingMessagingService` rings; Decline then
  goes straight to the server with a one-time ticket. `RingActivity` is the full-screen ring.
- `KeepAliveService` holds the foreground services that let a call, an upload or the live connection go
  on in the background. The work itself stays in the page (`web/src/lib/phone.js`), so swiping the app
  away ends it.
- `web/src/lib/android-level.json` is built into both the website and the app. **Raise the number when
  the Android part gains something people should update for**: apps with a lower number show "There's a
  new version of the Human app".
- The pages need Android System WebView 107 or newer. With an older one, the app says how to update it.
- Web views ignore downloads, so the app saves files (chat photos and videos, your data export) to the
  phone's Downloads folder itself.
- The app's storage holds your sign-in and the private keys for encrypted chats, so Android's backups
  are turned off for it. On a new phone, sign in again.
- After you sign in, the app asks for notification permission and sends its Firebase token to
  `POST /api/push/devices`. The token is tied to that sign-in: signing out, or signing that device
  out from Settings, stops its notifications. Whenever the server saves a notification or a chat
  message, `api/src/push.rs` sends it through Firebase. Chats you muted don't notify.
- Every build is signed with the same key (`web/android/app/human-sideload.jks`), so updates install
  over each other. This key is only for installing the APK yourself. For the Play Store, make a
  private key and give it to CI through the `ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` environment variables.

## Publishing to Google Play

When you want other people to install it from the Play Store:

1. Put Human on a real https domain ([Operations](OPERATIONS.md)) and set `HUMAN_SERVER_URL` to it.
   For a public app, consider hiding the address screen and always opening that domain.
2. Create a private upload key (`keytool -genkeypair -v -keystore upload.jks -alias upload -keyalg RSA -keysize 2048 -validity 10000`)
   and keep it safe and out of git.
3. Build an app bundle with that key: `./gradlew bundleRelease` with the `ANDROID_KEYSTORE_*`
   variables set.
4. Create a developer account at https://play.google.com/console ($25 once) and upload the
   `.aab` from `app/build/outputs/bundle/release/`.
