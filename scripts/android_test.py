"""Installs the Android app on a running emulator and uses it like a person would.

Usage: python scripts/android_test.py path/to/app.apk [screenshot folder]
Needs `adb` with one emulator (a Google APIs image, so Chrome is there, adb can be root, and pages can be inspected) and
the Human stack on port 8080 of this computer, in test mode (DEV_MODE=true).
Uses only the Python standard library. Screenshots of every step help when something fails.
"""
import base64
import http.client
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET

APK = sys.argv[1]
SHOTS = sys.argv[2] if len(sys.argv) > 2 else "android-screenshots"
APP = "app.human.social"
HOST = "10.0.2.2:8080"  # how an emulator reaches the computer it runs on
DEVTOOLS = 9333  # a free port on this computer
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
    print("In front:", front(), [label(n) for n in nodes() if label(n)][:20])
    print("On the page:", on_page(lambda page: page.js("location.href + ' ' + document.body.innerText")))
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
    """What Android itself shows, such as dialogs. Pages are read by look() instead: Chrome stops
    describing a page to Android after a few quiet seconds, so parts of it went missing here."""
    sh("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml")
    try:
        return list(ET.fromstring(adb("exec-out", "cat", "/sdcard/ui.xml")).iter("node"))
    except ET.ParseError:
        phone_gone()
        return []


def label(n):
    return n.get("text") or n.get("content-desc") or n.get("hint") or ""


class Page:
    """The page in front, in the app or in Chrome, through the DevTools connection that test phones
    leave open. A small WebSocket client, so this needs nothing but Python."""

    def __init__(self):
        if front() == "com.android.chrome":
            name, part = "chrome_devtools_remote", "/app-signin"
        else:
            name, part = f"webview_devtools_remote_{sh(f'pidof {APP}')}", ""
        adb("forward", f"tcp:{DEVTOOLS}", f"localabstract:{name}")
        with urllib.request.urlopen(f"http://127.0.0.1:{DEVTOOLS}/json", timeout=10) as r:
            pages = [p for p in json.load(r) if p["type"] == "page" and part in p["url"] and "webSocketDebuggerUrl" in p]
        if not pages:
            raise OSError("no page is open")
        self.sock = socket.create_connection(("127.0.0.1", DEVTOOLS), timeout=10)
        path = urllib.parse.urlparse(pages[0]["webSocketDebuggerUrl"]).path
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{DEVTOOLS}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        self.file = self.sock.makefile("rb")
        if b" 101 " not in self.file.readline():
            raise OSError("the page didn't accept the connection")
        while self.file.readline().strip():
            pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.file.close()
        self.sock.close()

    def read(self, size):
        data = self.file.read(size)
        if len(data) < size:
            raise OSError("the page went away")
        return data

    def call(self, method, **params):
        data = json.dumps({"id": 1, "method": method, "params": params}).encode()
        mask = os.urandom(4)
        size = bytes([0x80 | len(data)]) if len(data) < 126 else b"\xfe" + struct.pack(">H", len(data))
        self.sock.sendall(b"\x81" + size + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(data)))
        text = b""
        while True:
            first, size = self.read(2)
            if size == 126:
                size = struct.unpack(">H", self.read(2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self.read(8))[0]
            part = self.read(size)
            if first & 15 == 8:
                raise OSError("the page closed the connection")
            if first & 15 > 2:
                continue
            text += part
            if first & 0x80:
                answer, text = json.loads(text), b""
                if answer.get("id") == 1:
                    if "error" in answer:
                        raise OSError(answer["error"]["message"])
                    return answer["result"]

    def js(self, code):
        result = self.call("Runtime.evaluate", expression=code, returnByValue=True)
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"])
        return result["result"].get("value")


# Everything visible on the page with its label, the innermost element last. Tapping scrolls to it first.
SEE = """(() => {
  const all = [...document.querySelectorAll("body *")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  });
  window.__seen = all;
  return all.map((e) => ({
    label: (e.getAttribute("aria-label") || e.placeholder || e.innerText || "").trim(),
    kind: e.matches("button,[role=button]") ? "button" : e.matches("a,[role=link]") ? "link"
      : e.matches("input,textarea") ? "field" : "",
  }));
})()"""


def on_page(use):
    """Runs use(page), or gives None while no page can be reached, such as when it's still starting."""
    try:
        with Page() as page:
            return use(page)
    except (OSError, ValueError, http.client.HTTPException):
        phone_gone()
        return None


def look(page, pattern, kind=None):
    """The place of the best match in the page's list: something to tap before plain text."""
    seen = page.js(SEE) or []
    found = [i for i, n in enumerate(seen) if re.search(pattern, n["label"]) and kind in (None, n["kind"])]
    return max(found, key=lambda i: (seen[i]["kind"] != "", i), default=None)


def find(pattern, kind=None):
    return on_page(lambda page: look(page, pattern, kind)) is not None


def clear_dialog():
    """A busy emulator complains that one of Android's own apps is slow. Only ours matters."""
    if front() in (APP, "com.android.chrome"):
        return
    seen = nodes()
    slow = [label(n) for n in seen if label(n).endswith("isn't responding")]
    if slow and not slow[0].startswith("Human"):
        for n in seen:
            if label(n) == "Wait":
                x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", n.get("bounds")))
                sh(f"input tap {(x1 + x2) // 2} {(y1 + y2) // 2}")


def wait(pattern, kind=None, secs=45):
    end = time.time() + secs
    while time.time() < end:
        if find(pattern, kind):
            return True
        clear_dialog()
        time.sleep(1)
    return False


def press(page, i):
    """Touches the middle of an element, as a finger would, once it stays in place: the keyboard moves the page."""
    where = f"""(() => {{ const e = window.__seen[{i}]; e.scrollIntoView({{ block: "center", behavior: "instant" }});
        const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }})()"""
    places = [page.js(where)]
    end = time.time() + 5
    while time.time() < end and (len(places) < 4 or len({tuple(p) for p in places[-4:]}) > 1):
        time.sleep(0.1)
        places.append(page.js(where))
    x, y = places[-1]
    page.call("Input.dispatchTouchEvent", type="touchStart", touchPoints=[{"x": x, "y": y}])
    try:
        page.call("Input.dispatchTouchEvent", type="touchEnd", touchPoints=[])
    except OSError:
        pass  # The tap worked and took us elsewhere, so there's no page left to answer.


def try_tap(pattern, kind=None):
    def use(page):
        i = look(page, pattern, kind)
        if i is not None:
            press(page, i)
        return i is not None

    return bool(on_page(use))


def tap(pattern, kind=None, secs=45):
    end = time.time() + secs
    while time.time() < end:
        if try_tap(pattern, kind):
            time.sleep(1)
            return
        clear_dialog()
        time.sleep(1)
    fail(f"find {pattern!r} to tap")


def tap_until(pattern, done, secs=45):
    """Taps a button until `done()`, as a person would: a tap gets lost while the keyboard slides away."""
    end = time.time() + secs
    tries = 0
    while time.time() < end:
        tries += bool(try_tap(pattern))
        pause = time.time() + 5
        while time.time() < pause:
            if done():
                if tries > 1:
                    print(f"      ({pattern} took {tries} taps)")
                return True
            clear_dialog()
            time.sleep(1)
    return False


def type_into(number, text):
    """Replaces what's in the page's first (0), second (1)... text box."""
    def use(page):
        boxes = [i for i, n in enumerate(page.js(SEE) or []) if n["kind"] == "field"]
        if len(boxes) <= number:
            return None
        press(page, boxes[number])
        end = time.time() + 5
        while time.time() < end and "mInputShown=true" not in sh("dumpsys input_method | grep mInputShown"):
            time.sleep(0.2)
        page.js(f"window.__seen[{boxes[number]}].select()")
        page.call("Input.insertText", text=text)
        return page.js(f"window.__seen[{boxes[number]}].value")

    end = time.time() + 45
    while time.time() < end:
        if on_page(use) == text:
            return
        time.sleep(1)
    fail(f"type into text box {number + 1}")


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
sh("echo 'chrome --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line")
sh("chmod 644 /data/local/tmp/chrome-command-line")
sh("am set-debug-app --persistent com.android.chrome")
sh("pm grant com.android.chrome android.permission.POST_NOTIFICATIONS")
sh(f"pm uninstall {APP}")
out = adb("install", "-r", APK, timeout=300)
check("the app installs", "Success" in out, out)
print("      WebView", sh("dumpsys webviewupdate | grep 'Current WebView package'").strip())

# ---------------------------------------------------------------- first launch
start()
check("first launch asks for the server", wait("Connect to Human", secs=90))
type_into(0, "10.0.2.2:9")
check("a wrong address says nothing answered", tap_until("^Connect$", lambda: find("Nothing answered")))
type_into(0, HOST)
check("the server opens in the app", tap_until("^Connect$", lambda: find("Log in"), secs=90))

# ---------------------------------------------------------------- Google sign-in through the browser
tap(r"^Log in$")
tap(r"^Google$")
tap(r"^Continue with Google$")
check("Google sign-in opens the browser", wait("Sign in to the Human app", secs=90) and front() == "com.android.chrome", front())
type_into(0, f"phone{RUN}@gmail.com")
type_into(1, "Phone Person")
tap_until("^Continue with Google$", lambda: front() == APP or find("Go back to the app"))
end = time.time() + 40
while time.time() < end and front() != APP:
    try_tap("Go back to the app")
    time.sleep(1)
check("the browser hands back to the app", front() == APP, front())
# A new person starts with two welcome steps.
check("a new person is welcomed", wait("^Welcome, ", secs=60))
tap("^Skip for now$", kind="button")
check("and offered people to follow", wait("^Follow a few people$"))
tap("^(Skip for now|Look around)$", kind="button")
check("the app is signed in", wait(r"^Settings$", secs=60))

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
    check(f"it opens again, still signed in ({i})", wait(r"^Settings$", secs=60) and not find(r"^Log in$"))

sh("input keyevent KEYCODE_HOME")
time.sleep(2)
pids = kill_page()
start()
check("the page comes back after Android stopped it in the background", pids and wait(r"^Settings$", secs=60), pids)

sh("cmd uimode night yes")
time.sleep(3)
shot("dark-mode")
sh("cmd uimode night no")

# ---------------------------------------------------------------- downloads and settings
tap(r"^Settings$")
tap(r"^Notifications$", kind="button")
check("notification settings are about this phone", wait("Notifications on this phone"))
sh("input keyevent KEYCODE_BACK")
check("back returns to the list of settings", wait("Download or delete") and front() == APP)
sh("rm -f /sdcard/Download/human-*")  # from an earlier run on the same phone
tap(r"^Download or delete$", kind="button")
tap(r"^Download$", kind="button")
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
check("it comes back by itself", wait(r"^Settings$", secs=90))

# ---------------------------------------------------------------- back button
for _ in range(6):
    if front() != APP:
        break
    sh("input keyevent KEYCODE_BACK")
    time.sleep(2)
check("back leaves the app from the first page", front() != APP, front())
start()
check("and it opens again where it was", wait(r"^Settings$", secs=60))

crashes = adb("logcat", "-d", "-b", "crash")
check("nothing crashed", APP not in crashes, crashes[-3000:])
print(f"\nAll {passed} checks passed.")
