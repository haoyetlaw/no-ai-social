"""Drives an Android emulator through adb: taps, types, reads the screen and takes screenshots.

Used by android_background_test.py, which needs Android's own screens as well as the page. Uses only the Python standard library.
"""
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

APK = sys.argv[1]
SHOTS = sys.argv[2] if len(sys.argv) > 2 else "android-screenshots"
APP = "app.human.social"
os.makedirs(SHOTS, exist_ok=True)
passed = 0
failed = []


def adb(*args, binary=False, timeout=120):
    try:
        r = subprocess.run(["adb", *args], capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        sys.exit(f"FAIL  the virtual phone stopped answering (adb {' '.join(args)[:80]})")
    return r.stdout if binary else (r.stdout + r.stderr).decode(errors="replace").strip()


def sh(cmd):
    return adb("shell", cmd)


def on_error(kind, error, trace):
    shot("ERROR")
    sys.__excepthook__(kind, error, trace)


sys.excepthook = on_error


def shot(name):
    with open(os.path.join(SHOTS, f"{passed:02d}-{name}.png"), "wb") as f:
        f.write(adb("exec-out", "screencap", "-p", binary=True))


def fail(name, detail=""):
    shot("FAILED")
    print("FAIL ", name, detail)
    print("On screen:", [" | ".join(dict.fromkeys(labels(n))) for n in nodes() if labels(n)][:60])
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
    out = sh("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml")
    if "ERROR" in out:
        print("      reading the screen:", out)
    try:
        return list(ET.fromstring(adb("exec-out", "cat", "/sdcard/ui.xml")).iter("node"))
    except ET.ParseError:
        return []


def label(n):
    return n.get("text") or n.get("content-desc") or n.get("hint") or ""


def labels(n):
    """Newer web views give an icon link's address as its text, and its real name beside it."""
    return [n.get(k) for k in ("text", "content-desc", "hint") if n.get(k)]


def find(pattern, cls=None, last=False):
    """The middle of the first thing that matches, or of the last: a dialog comes after the page behind it."""
    seen = nodes()
    # A busy emulator complains that one of Android's own apps is slow. Only ours matters.
    slow = [label(n) for n in seen if label(n).endswith("isn't responding")]
    if slow and not slow[0].startswith("Human") and pattern != "^Wait$":
        at = find("^Wait$")
        if at:
            sh(f"input tap {at[0]} {at[1]}")
        return None
    for n in reversed(seen) if last else seen:
        if any(re.search(pattern, x) for x in labels(n)) and (cls is None or n.get("class", "").endswith(cls)):
            x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", n.get("bounds")))
            if x2 > x1 and y2 > y1:
                return (x1 + x2) // 2, (y1 + y2) // 2
    return None


def wait(pattern, cls=None, secs=45, last=False):
    end = time.time() + secs
    while time.time() < end:
        at = find(pattern, cls, last)
        if at:
            return at
        time.sleep(1)
    return None


def tap(pattern, cls=None, secs=45, last=False):
    at = wait(pattern, cls, secs, last)
    if not at:
        fail(f"find {pattern!r} to tap")
    sh(f"input tap {at[0]} {at[1]}")
    time.sleep(1)


def red_button(raw):
    """The middle of a red button in a raw screenshot, or None. App icons can be red too, but are under 200 pixels wide."""
    w, h = int.from_bytes(raw[:4], "little"), int.from_bytes(raw[4:8], "little")
    first = len(raw) - w * h * 4
    for y in range(0, h, 8):
        run = 0
        for x in range(0, w + 8, 8):
            i = first + (y * w + x) * 4
            if x < w and raw[i] > 190 and raw[i + 1] < 75 and raw[i + 2] < 75:
                run += 1
            elif run >= 25:
                return x - run * 4, y + 24  # the button's top edge, and a little down
            else:
                run = 0
    return None


def tap_red_in_notifications(secs=20):
    """Android can't list what's on a screen with a running clock, such as a call's, so this looks for the colour."""
    end = time.time() + secs
    while time.time() < end:
        # Again each time: it closes by itself while the phone is still going to the home screen.
        sh("cmd statusbar expand-notifications")
        time.sleep(2)
        at = red_button(adb("exec-out", "screencap", binary=True))
        if at:
            shot("red-button")
            sh(f"input tap {at[0]} {at[1]}")
            return
    fail("find the red button to tap")


def press(pattern, done, cls=None, last=False):
    """Taps a button until `done()`: a slow phone misses a tap while the keyboard slides away."""
    for tries in range(4):
        if find(pattern, cls):
            tap(pattern, cls, last=last)
        end = time.time() + 12
        while time.time() < end:
            if done():
                if tries:
                    print(f"      ({pattern} took {tries + 1} taps)")
                return True
            time.sleep(1)
    return False


def fields():
    """The text boxes on the page, top to bottom, without Chrome's address bar."""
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


def hide_keyboard():
    if "mInputShown=true" in sh("dumpsys input_method | grep mInputShown"):
        sh("input keyevent KEYCODE_BACK")
        time.sleep(1)


def front():
    m = re.search(r"mCurrentFocus=.*?([\w.]+)/", sh("dumpsys window | grep mCurrentFocus"))
    return m.group(1) if m else ""


def start():
    sh(f"am start -W -n {APP}/.MainActivity")


def prepare():
    """A quiet phone with the app freshly installed."""
    adb("root")
    time.sleep(3)
    adb("wait-for-device")
    for scale in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
        sh(f"settings put global {scale} 0")
    # A busy emulator complains that Android's own apps are slow, on top of ours. finish() looks for our own.
    sh("settings put global hide_error_dialogs 1")
    sh("settings put secure show_ime_with_hard_keyboard 0")
    sh(f"pm uninstall {APP}")
    out = adb("install", "-r", APK, timeout=300)
    check("the app installs", "Success" in out, out)
    print("      Android", sh("getprop ro.build.version.release"), sh("dumpsys webviewupdate | grep 'Current WebView package'").strip())


def section(run):
    """Runs a part of a test right away. When it fails, the rest still runs from a fresh start of the app, and finish() fails."""
    try:
        run()
    except SystemExit as e:
        if e.code != 1:
            raise
        failed.append(run.__name__)
        sh(f"am force-stop {APP}")
        sh("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; cmd statusbar collapse")
        start()
    return run


def finish():
    crashes = adb("logcat", "-d", "-b", "crash")
    check("nothing crashed", APP not in crashes, crashes[-3000:])
    stuck = [line for line in adb("logcat", "-d", "-s", "ActivityManager:E").splitlines() if f"ANR in {APP}" in line]
    check("nothing got stuck", not stuck, stuck)
    if failed:
        sys.exit(f"\nFAIL  {passed} checks passed, but not these parts: {', '.join(failed)}")
    print(f"\nAll {passed} checks passed.")
