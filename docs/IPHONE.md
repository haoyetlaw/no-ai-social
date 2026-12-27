# Human on iPhone and iPad

There's no App Store app yet: that needs a paid Apple developer account. Until then people install the
website from Safari, and it behaves like an app: its own icon and launch screen, full screen, a back
button, pull to refresh, and notifications.

## Install it

The site must be on `https://` (see [LAUNCH.md](LAUNCH.md)); `http://` addresses open, but without
notifications, calls or the offline screen.

1. Open the site in **Safari** and tap **Share** (tap the three dots next to the address first if it
   isn't there).
2. Choose **Add to Home Screen**, leave **Open as Web App** on if it's shown, and tap **Add**.
3. Open Human from its icon and log in. It's a separate device from Safari, with its own sign-in and
   its own encryption key.
4. Tap **Turn on** on the card at the top of Home to get notifications (iOS 16.4 or newer).

## How it works

| Piece | Where |
| --- | --- |
| App details and icon | `web/public/manifest.json`, `web/public/icons/` |
| Launch screens, one per screen size | `web/public/launch/`, made by `web/assets/make-iphone-images.py` |
| Notifications and the offline screen | `web/public/sw.js`, `web/public/offline.html` |
| Sending notifications | `api/src/web_push.rs` (no setup and no Apple account needed) |
| Notch, keyboard and Home Screen behaviour | `web/src/lib/device.js`, `web/src/styles/phone.css` |
| Install card, back button, pull to refresh | `web/src/components/Phone.jsx`, `Layout.jsx` |

A new iPhone with a new screen size shows a plain launch screen until its size is added to
`web/src/lib/launch-screens.json` and the script is run again.

## Try it on a real phone

The automatic tests use Safari's engine and an iPhone's screen size, but not a real iPhone. Check
these by hand after a big change:

- [ ] The icon and the launch screen look right, in light and dark mode.
- [ ] Nothing sits under the status bar, the notch or the home bar, also with the phone sideways.
- [ ] In a chat, the message box sits right above the keyboard, and the page doesn't zoom in.
- [ ] A message arrives as a notification while Human is closed, and tapping it opens that chat.
- [ ] A voice and a video call: sound both ways, switching cameras, and the screen staying on.
- [ ] A call that comes in while Human is open rings out loud (after you've tapped the screen once).
- [ ] Shorts and long videos play, also full screen and with sound.
- [ ] Sign in with Google works from the Home Screen icon.
- [ ] In airplane mode, opening Human says it's offline, and it comes back by itself.

## What iPhones don't allow a web app

- Ringing like a phone call while Human is closed. A call arrives as an ordinary notification.
- Uploading in the background: a long upload stops if you leave the app.
- Installing with one tap, or being found in the App Store.
