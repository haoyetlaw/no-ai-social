"""Installs the Android app on a running emulator and uses it like a person would.

Usage: python scripts/android_test.py path/to/app.apk [screenshot folder]
Needs `adb` with one emulator (a Google APIs image, so Chrome is there and adb can be root) and
the Human stack on port 8080 of this computer, in test mode (DEV_MODE=true).
Uses only the Python standard library. Screenshots of every step help when something fails.
"""
import json
import os
import re
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree as ET

APK = sys.argv[1]
SHOTS = sys.argv[2] if len(sys.argv) > 2 else "android-screenshots"
APP = "app.human.social"
HOST = "10.0.2.2:8080"  # how an emulator reaches the computer it runs on
RUN = uuid.uuid4().hex[:6]
os.makedirs(SHOTS, exist_ok=True)
passed = 0


def phone_gone():
    """Stops with code 75 if the virtual phone itself has crashed or hangs, which says nothing about the app."""
    try:
        r = subprocess.run(["adb", "shell", "echo alive"], capture_output=True, timeout=30)
        if b"alive" in r.stdout:
            return
        why = r.stderr.decode(errors="replace").strip()
    except subprocess.TimeoutExpired:
        why = "it doesn't answer"
    print("The virtual phone stopped working:", why)
    sys.exit(75)


def adb(*args, binary=False, timeout=120):
    try:
        r = subprocess.run(["adb", *args], capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        phone_gone()
        raise
    return r.stdout if binary else (r.stdout + r.stderr).decode(errors="replace").strip()


def sh(cmd):
    return adb("shell", cmd)


def shot(name):
    with open(os.path.join(SHOTS, f"{passed:02d}-{name}.png"), "wb") as f:
        f.write(adb("exec-out", "screencap", "-p", binary=True))


def fail(name, detail=""):
    phone_gone()
    shot("FAILED")
    print("FAIL ", name, detail)
    print("On screen:", [label(n) for n in nodes() if label(n)][:60])
    print(adb("logcat", "-d", "-s", "Capacitor", "Capacitor/Console", "AndroidRuntime:E", "ActivityTaskManager", "DEBUG")[-6000:])
    sys.exit(1)


def check(name, ok, detail=""):
    global passed
    if not ok:
        fail(name, detail)
    passed += 1
    print("ok   ", name)
    shot(re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:50])


def nodes():
    """Everything on screen, web page included, as Android's accessibility services see it."""
    sh("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml")
    try:
        return list(ET.fromstring(adb("exec-out", "cat", "/sdcard/ui.xml")).iter("node"))
    except ET.ParseError:
        phone_gone()
        return []


def label(n):
    return n.get("text") or n.get("content-desc") or n.get("hint") or ""


def find(pattern, cls=None):
    seen = nodes()
    # A busy emulator complains that one of Android's own apps is slow. Only ours matters.
    slow = [label(n) for n in seen if label(n).endswith("isn't responding")]
    if slow and not slow[0].startswith("Human") and pattern != "^Wait$":
        at = find("^Wait$")
        if at:
            sh(f"input tap {at[0]} {at[1]}")
        return None
    for n in seen:
        if re.search(pattern, label(n)) and (cls is None or n.get("class", "").endswith(cls)):
            x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", n.get("bounds")))
            if x2 > x1 and y2 > y1:
                return (x1 + x2) // 2, (y1 + y2) // 2
    return None


def look_again(times):
    """The page sometimes describes only part of itself, though all of it is on screen. A change
    around it makes it describe itself again: the notification shade first, then turning the phone.
    The app stays open through both."""
    print(f"      (the page may not have described all of itself, asking again, {times})")
    if times % 2:
        sh("cmd statusbar expand-notifications; sleep 1; cmd statusbar collapse; sleep 1")
    else:
        sh("cmd window user-rotation lock 1; sleep 2; cmd window user-rotation lock 0; sleep 2")


def wait(pattern, cls=None, secs=45):
    end = time.time() + secs
    looks = 0
    while time.time() < end:
        at = find(pattern, cls)
        if at:
            return at
        looks += 1
        if looks % 5 == 0:
            look_again(looks // 5)
        time.sleep(1)
    return None


def tap(pattern, cls=None, secs=45):
    at = wait(pattern, cls, secs)
    if not at:
        fail(f"find {pattern!r} to tap")
    sh(f"input tap {at[0]} {at[1]}")
    time.sleep(1)


def fields(count, secs=60):
    """The text boxes on the page, top to bottom, without Chrome's address bar."""
    end = time.time() + secs
    looks = 0
    while time.time() < end:
        out = text_boxes()
        if len(out) == count:
            return out
        looks += 1
        if looks % 5 == 0:
            look_again(looks // 5)
        time.sleep(1)
    fail(f"find {count} text boxes")


def text_boxes():
    out = []
    for n in nodes():
        if n.get("class", "").endswith("EditText") and not n.get("resource-id", "").endswith("url_bar"):
            x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", n.get("bounds")))
            out.append(((x1 + x2) // 2, (y1 + y2) // 2))
    return out


def type_into(at, text):
    sh(f"input tap {at[0]} {at[1]}")
    time.sleep(1)
    sh(f"input text '{text.replace(' ', '%s')}'")
    time.sleep(1)


# Only someone signed in has any of these on the first page.
SIGNED_IN = r"^(Settings|Create|Add to your story)$"


def front():
    m = re.search(r"mCurrentFocus=.*?([\w.]+)/", sh("dumpsys window | grep mCurrentFocus"))
    return m.group(1) if m else ""


def start():
    sh(f"am start -W -n {APP}/.MainActivity")


# ---------------------------------------------------------------- set up the phone
adb("root")
time.sleep(3)
adb("wait-for-device")
for scale in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
    sh(f"settings put global {scale} 0")
sh("settings put secure show_ime_with_hard_keyboard 0")
# Skip Chrome's welcome screens.
sh("echo 'chrome --force-renderer-accessibility --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line")
# Web pages describe themselves to accessibility services only while one is running, and
# uiautomator is one for just a moment per look. Without this they sometimes looked empty.
sh("echo 'webview --force-renderer-accessibility' > /data/local/tmp/webview-command-line")
sh("chmod 644 /data/local/tmp/webview-command-line /data/local/tmp/chrome-command-line")
sh("am set-debug-app --persistent com.android.chrome")
sh("pm grant com.android.chrome android.permission.POST_NOTIFICATIONS")
sh(f"pm uninstall {APP}")
out = adb("install", "-r", APK, timeout=300)
check("the app installs", "Success" in out, out)
print("      WebView", sh("dumpsys webviewupdate | grep 'Current WebView package'").strip())

# ---------------------------------------------------------------- first launch
start()
check("first launch asks for the server", wait("Connect to Human", secs=90))
type_into(fields(1)[0], "10.0.2.2:9")
tap("^Connect$")
check("a wrong address says nothing answered", wait("Nothing answered"))
at = fields(1)[0]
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
type_into(fields(2)[0], f"phone{RUN}@gmail.com")
# The keyboard may have moved the page, so look again.
type_into(fields(2)[1], "Phone Person")
sh("input keyevent KEYCODE_ENTER")
end = time.time() + 40
while time.time() < end and front() != APP:
    if find("Go back to the app"):
        tap("Go back to the app")
    time.sleep(1)
check("the browser hands back to the app", front() == APP, front())
check("the app is signed in", wait(SIGNED_IN, secs=60))

# ---------------------------------------------------------------- the app survives
def kill_page():
    pids = [line.split()[0] for line in sh("ps -A -o PID,NAME | grep webview | grep sandboxed").split("\n") if line.strip()]
    for pid in pids:
        sh(f"kill -9 {pid}")
    time.sleep(4)
    return pids


start()
time.sleep(3)
# More than once, because this depends on timing.
before = sh(f"pidof {APP}")
for i in range(1, 5):
    pids = kill_page()
    check(f"losing the page's process doesn't close the app ({i})", pids and front() == APP and sh(f"pidof {APP}") == before, f"{pids} {front()} {before} {sh(f'pidof {APP}')}")
    check(f"it opens again, still signed in ({i})", wait(SIGNED_IN, secs=60) and not find(r"^Log in$"))

sh("input keyevent KEYCODE_HOME")
time.sleep(2)
pids = kill_page()
start()
check("the page comes back after Android stopped it in the background", pids and wait(SIGNED_IN, secs=60), pids)

sh("cmd uimode night yes")
time.sleep(3)
shot("dark-mode")
sh("cmd uimode night no")

# ---------------------------------------------------------------- downloads and settings
tap(r"^Settings$")
tap(r"^Notifications$", cls="Button")
check("notification settings are about this phone", wait("Notifications on this phone"))
sh("input keyevent KEYCODE_BACK")
check("back returns to the list of settings", wait("Download or delete") and front() == APP)
sh("rm -f /sdcard/Download/human-*")  # from an earlier run on the same phone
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
check("it comes back by itself", wait(SIGNED_IN, secs=90))

# ---------------------------------------------------------------- back button
for _ in range(6):
    if front() != APP:
        break
    sh("input keyevent KEYCODE_BACK")
    time.sleep(2)
check("back leaves the app from the first page", front() != APP, front())
start()
check("and it opens again where it was", wait(SIGNED_IN, secs=60))

crashes = adb("logcat", "-d", "-b", "crash")
check("nothing crashed", APP not in crashes, crashes[-3000:])
print(f"\nAll {passed} checks passed.")
