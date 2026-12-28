# Launch guide

How to put Human on the internet for real people. You don't need to know about servers: you'll
copy and paste about ten lines. Set aside an afternoon, because some steps involve waiting.

Prices were checked on 27 December 2026 and don't include VAT.

## What you need

| | Recommended | Cost |
| --- | --- | --- |
| A name, such as `human.example` | [Cloudflare Registrar](https://www.cloudflare.com/products/registrar/) | about $10 to $15 a year for a .com |
| A server | [OVHcloud VPS-2](https://www.ovhcloud.com/en/vps/): 4 cores, 8 GB of memory, 75 GB of disk, with **Ubuntu 24.04** | from about €7 a month |
| Email sending | [Resend](https://resend.com/pricing), free plan | free up to 100 emails a day, then $20 a month |
| Storage for a second backup | [Backblaze B2](https://www.backblaze.com/cloud-storage/pricing) | $6.95 a month per 1,000 GB |

Any server with Ubuntu, 4 cores and 8 GB of memory works. Hetzner's CX33 is just as good for about
the same price, but has been sold out for weeks. Pick a location close to your users.

**How many people fit on it?** About 1,500 using the app at the same moment. If one in twenty of your daily users is
on at the busiest time, that's around 30,000 people a day; the one in twenty is a guess, so watch your own
numbers. The 1,500 was measured on a 4-core test machine with 100,000 made-up accounts, each person doing
something every 10 seconds. A real server may be somewhat faster or slower, and it was not measured with
HTTPS in front. Two things can run out sooner:

- **Videos.** A one-minute video takes about a minute to convert, one or two at a time. If many people post videos
  at once, they wait longer, but the app stays usable for everyone else.
- **Disk.** Photos and videos fill the 75 GB long before the accounts do.

100 emails a day means roughly 100 sign-ups a day. If you expect more in the first week, take the
paid plan first.

## 1. Before anything else

- **Read the privacy policy and terms.** They're in the app at `/privacy` (English and Malay) and
  `/terms`, and the texts are in `web/src/legal`. They describe what the app really does, but ask a
  lawyer to check them, and a native speaker to read the Malay one. Google asks for a privacy policy
  before everyone can use Google sign-in.
- **Choose the name and email people will see there.** Setup asks for them. A company name and a
  separate address, such as `hello@human.example`, keep your own details private.
- **Know the age rules.** People must be 13, or older in these countries, and under-18s need a
  parent's agreement, as Malaysia's data protection rules require. The app goes by the birthday and
  country people give; it doesn't check papers.

  | Age | Where (checked 27 December 2026) |
  | --- | --- |
  | 16 | Australia, Indonesia; Brazil, Gabon and Vietnam, where younger people need a parent's account |
  | 15 | Greece (from 1 January 2027), Turkey, United Arab Emirates |

  Australia, Greece, Indonesia, Turkey and the Emirates also expect platforms to check ages, so ask a
  lawyer before you advertise there. Malaysia's own minimum of 16 is for platforms with 8 million users
  there. Coming next: the United Kingdom (16, planned for 26 May 2027) and Italy (15, or 13 with a
  parent). Some US states want a parent's consent. These rules change often:
  [this overview](https://en.wikipedia.org/wiki/Social_media_age_verification_laws_by_country) and
  [this one](https://wired-parents.com/social-media-age-restrictions-children-by-country/) follow them.
  The ages are in `HIGHER_AGES` in `api/src/routes/birthday.rs`; change the terms with them.
- **Decide who reads reports.** People will post things you have to remove. Someone needs to look at
  Admin > Moderation > Reports every day.

## 2. Buy the name and the server

Buy both with your own accounts. When you order the server, choose **Ubuntu 24.04**. You'll get its
**public IPv4 address** (four numbers, such as `203.0.113.7`) and a way to log in.

If the host has a firewall page, open exactly these and nothing else:

| Port | For |
| --- | --- |
| TCP 22 | you, logging in |
| TCP 80 and 443, UDP 443 | the website |
| TCP and UDP 3478, UDP 20160 to 20359 | voice and video calls |

## 3. Point the name at the server

Where you bought the name, open its **DNS** page and add a record:

- Type **A**, name **@**, value: the server's IPv4 address.
- On Cloudflare, switch the orange cloud to grey (**DNS only**). Otherwise calls and visitors'
  addresses don't work.

It can take up to an hour to work everywhere.

## 4. Set up the server

Open a terminal (on Windows: PowerShell) and log in with the command your host shows, such as
`ssh ubuntu@203.0.113.7`. Then paste this, one block at a time.

Install [Docker](https://docs.docker.com/engine/install/ubuntu/), which runs everything:

```bash
curl -fsSL https://get.docker.com | sudo sh
```

Download the app and set it up:

```bash
git clone https://github.com/haoyetlaw/no-ai-social human
cd human
sudo scripts/setup-server.sh
```

It asks for the name, your email, the server's address and who runs the site, makes up all the passwords, and starts
the site. The first time takes 10 to 20 minutes. HTTPS sets itself up and renews by itself.

**Now copy the settings somewhere safe.** Show them with `sudo cat .env` and save the text in your
password manager. If the server is ever lost, you need `OFFSITE_PASSPHRASE` from it to open the backups.

From here on, start commands with `sudo`, inside the `human` folder.

## 5. Turn on email

Until this is done nobody can confirm their email or reset a password, and you can't become the admin.

1. Sign up at Resend and add your domain. It shows a few DNS records; add them like in step 3 and
   wait for the green tick.
2. Create an API key.
3. On the server, open the settings with `sudo nano .env` and fill in:

   ```
   SMTP_HOST=smtp.resend.com
   SMTP_USERNAME=resend
   SMTP_PASSWORD=the API key
   ```

   Save with Ctrl+O, Enter, and leave with Ctrl+X.
4. Apply it: `sudo docker compose up -d`

Then sign up on your site with the email you gave in step 4 and tap the link in the email. The
**Admin** link appears at the bottom of the menu.

Last, protect that account: turn on **Settings > Sign-in details > Second step** and save the
recovery codes in your password manager. If you ever lose both your phone and the codes, run
`sudo docker compose exec api api second-step-off your_username` on the server.

## 6. Turn on Google sign-in (optional)

Follow [Set up Google sign-in](OPERATIONS.md#set-up-google-sign-in), put the client ID in `.env` as
`GOOGLE_CLIENT_ID`, and run `sudo docker compose up -d`. Google wants your privacy policy's address.

## 7. Keep a second copy of the backups

Every night the server saves the database, photos and videos, and tries out the database copy to
be sure it can be restored. Those copies are on the same server, so also keep one somewhere else:

1. At Backblaze, create a **private** bucket, and an application key that can read and write only
   that bucket.
2. In `.env` (`sudo nano .env`), fill in what Backblaze shows:

   ```
   OFFSITE_ENDPOINT=https://s3.eu-central-003.backblazeb2.com
   OFFSITE_REGION=eu-central-003
   OFFSITE_BUCKET=the bucket's name
   OFFSITE_ACCESS_KEY=the keyID
   OFFSITE_SECRET_KEY=the applicationKey
   ```
3. `sudo docker compose up -d`, then `sudo scripts/backup.sh` to make the first one now.

It is encrypted on your server first, so Backblaze can't read it.

## 8. Check, then open the doors

```bash
sudo scripts/launch-check.sh
```

It lists what is fine, what to **FIX** first and what can wait. When it says "Ready for people":

- Open **Admin > Site > Security** on the site. It shows the same kind of list.
- Sign up with a second email address and see the confirmation arrive.
- Call yourself between two phones, one of them on mobile data.
- In **Admin > Site > Settings**, delete sample content and test accounts if you added any.
- Have a free service such as [UptimeRobot](https://uptimerobot.com) watch
  `https://your-name/api/health`, so you hear about it when the site is down.

To put your address in the Android app, see [Android](ANDROID.md).

## Later

Log in as in step 4 and go to the folder first: `cd human`.

**Update to the newest version:** `sudo scripts/update.sh`. It backs up first, and tells you when the new
version has settings to fill in. After the first update from a version before 27 December 2026, everyone is
asked for their birthday and country once.

**Update the server itself**, once a month:
`sudo apt update && sudo apt upgrade -y && sudo reboot`; the site comes back by itself.

**Bring back a backup:** `sudo scripts/restore.sh` lists them, and `sudo scripts/restore.sh <name>`
brings one back. The site is away for a few minutes. What was there before is kept until you remove it.

**Bring what's in your test copy to the server:** starting empty is better, because in test mode anyone could sign
in as anyone. If you do want it, make a backup on your computer (**backup.bat**), and in PowerShell, in the app's
folder there, copy it over with your own login and address:

```
scp -r backups ubuntu@203.0.113.7:from-home
```

Then on the server:

```bash
sudo mkdir -p backups/db backups/media
sudo cp ../from-home/db/*.dump backups/db/
sudo cp -r ../from-home/media/. backups/media/
sudo scripts/restore.sh                  # lists them; then run it again with a name
sudo rm -r ../from-home
```

Everything on the server is replaced, accounts too. People sign in again, and can only read their old
encrypted messages with a recovery code (**Messages > Turn on message backup**, saved before the move).

**The server is gone:** get a new one and do steps 2 to 4 again. Then, in the new `.env`, put
`OFFSITE_PASSPHRASE` and the other `OFFSITE_` lines, the email settings and `JWT_SECRET` from the copy
in your password manager, but keep the new `POSTGRES_PASSWORD`. Then:

```bash
sudo docker compose up -d
sudo scripts/restore.sh --offsite        # downloads the copy and lists what's in it
sudo scripts/restore.sh <name>           # brings it back
```

**An update went wrong:** the script shows the version you came from, such as `424f388`. Go back to it with

```bash
sudo git checkout 424f388
sudo docker compose up -d --build
```

If that ends with `api-1 is unhealthy`, the update had already changed the database, and the older version
can't read it. Bring back the backup made just before the update as well: `sudo scripts/restore.sh` lists them,
with the date and time (UTC) in each name. What people did since then goes. To get back on track later, run
`sudo git checkout main` before the next update.

**Something else is wrong:** `sudo scripts/launch-check.sh` usually says what. `sudo docker compose logs
--tail 50 api` shows the app's last messages. It's safe to paste those to someone who helps you, but
never the `.env` file.

## What stops you from making a dangerous mistake

- The app refuses to start in test mode on a public address, with a sample or short password, or
  without https, and says which setting to change.
- The database, file storage and the app's inside parts can't be reached from the internet.
- A wiped or brand-new server can't overwrite good backups with empty ones.
