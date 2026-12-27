"""Installs the Android app on a running emulator and uses it like a person would.

Usage: python scripts/android_test.py path/to/app.apk [screenshot folder]
Needs `adb` with one emulator (a Google APIs image, so Chrome is there and adb can be root) and
the Human stack on port 8080 of this computer, in test mode (DEV_MODE=true).
Uses only the Python standard library. Screenshots of every step help when something fails.
"""
import json
import time
import uuid

from android_phone import APP, adb, check, fields, find, finish, front, prepare, sh, shot, start, tap, type_into, wait

HOST = "10.0.2.2:8080"  # how an emulator reaches the computer it runs on
RUN = uuid.uuid4().hex[:6]


def signed_in(secs):
    """The Settings button is there. Chrome's web view sometimes leaves buttons that are plainly on screen
    out of what Android lists, until the page is drawn again, so leave the app and come back before giving up."""
    if wait(r"(?i)^settings$", secs=secs):
        return True
    sh("input keyevent KEYCODE_HOME")
    time.sleep(8)
    start()
    return wait(r"(?i)^settings$", secs=30)


# ---------------------------------------------------------------- set up the phone
prepare()
# Skip Chrome's welcome screens.
sh("echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line")
sh("am set-debug-app --persistent com.android.chrome")
sh("pm grant com.android.chrome android.permission.POST_NOTIFICATIONS")

# ---------------------------------------------------------------- first launch
start()
check("first launch asks for the server", wait("Connect to Human", secs=90))
type_into(fields()[0], "10.0.2.2:9")
tap("^Connect$")
check("a wrong address says nothing answered", wait("Nothing answered"))
at = fields()[0]
sh(f"input tap {at[0]} {at[1]}")
sh("input keyevent KEYCODE_MOVE_END")
sh("input keyevent " + " ".join(["KEYCODE_DEL"] * 20))
type_into(at, HOST)
tap("^Connect$")
check("the server opens in the app", wait(r"Log in", secs=90))

# ---------------------------------------------------------------- Google sign-in through the browser
tap(r"^Log in$")
tap(r"^Google$")
tap(r"^Continue with Google$")
check("Google sign-in opens the browser", wait("Sign in to the Human app", secs=90) and front() == "com.android.chrome", front())
type_into(fields()[0], f"phone{RUN}@gmail.com")
# The keyboard may have moved the page, so look again.
type_into(fields()[-1], "Phone Person")
sh("input keyevent KEYCODE_ENTER")
end = time.time() + 40
while time.time() < end and front() != APP:
    if find("Go back to the app"):
        tap("Go back to the app")
    time.sleep(1)
check("the browser hands back to the app", front() == APP, front())
check("the app is signed in", signed_in(60))

# ---------------------------------------------------------------- the app survives
start()
time.sleep(3)
pids = sh("ps -A -o PID,NAME | grep webview | grep sandboxed").split("\n")
before = sh(f"pidof {APP}")
for line in pids:
    if line.strip():
        sh(f"kill -9 {line.split()[0]}")
time.sleep(4)
check("losing the page's process doesn't close the app", front() == APP and sh(f"pidof {APP}") == before, f"{front()} {before} {sh(f'pidof {APP}')}")
check("and it is still signed in", signed_in(60) and not find(r"^Log in$"))

sh("cmd uimode night yes")
time.sleep(3)
shot("dark-mode")
sh("cmd uimode night no")

# ---------------------------------------------------------------- downloads and settings
tap(r"(?i)^settings$")
tap(r"^Notifications$", cls="Button")
check("notification settings are about this phone", wait("Notifications on this phone"))
sh("input keyevent KEYCODE_BACK")
check("back returns to the list of settings", wait("Download or delete") and front() == APP)
tap(r"^Download or delete$", cls="Button")
tap(r"^Download$", cls="Button")
check("your data downloads", wait("Saved to your phone"))
saved = sh("ls /sdcard/Download | grep human-")
check("the file is in Downloads and complete", saved.endswith(".json") and json.loads(adb("exec-out", "cat", f"/sdcard/Download/{saved}")), saved)

# ---------------------------------------------------------------- losing the connection
sh(f"am force-stop {APP}")
sh("cmd connectivity airplane-mode enable")
time.sleep(3)
start()
check("without a connection it says so", wait("Can.t reach Human", secs=60))
sh("cmd connectivity airplane-mode disable")
check("it comes back by itself", signed_in(90))

# ---------------------------------------------------------------- back button
for _ in range(6):
    if front() != APP:
        break
    sh("input keyevent KEYCODE_BACK")
    time.sleep(2)
check("back leaves the app from the first page", front() != APP, front())
start()
check("and it opens again where it was", signed_in(60))

finish()
