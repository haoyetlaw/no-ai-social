"""What the Android app does while it isn't on screen, on a running emulator: ringing over the lock
screen, calls that keep the microphone, uploads that go on, sharing from other apps, and staying
connected without Firebase. Works on Android 10 and newer.

Usage: python scripts/android_background_test.py path/to/app.apk [screenshot folder]
Needs the same as android_test.py, plus `docker compose` and the fixtures folder.
"""
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
import uuid

from android_phone import APP, adb, check, fail, fields, find, finish, front, hide_keyboard, labels, nodes, prepare, press, section, sh, shot, start, tap, tap_red_in_notifications, type_into, wait

BASE = "http://localhost:8080"
RUN = uuid.uuid4().hex[:6]
HERE = os.path.dirname(os.path.abspath(__file__))
ME, FRIEND = f"phone_{RUN}", f"friend_{RUN}"


def api(method, path, body=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{BASE}/api{path}", method=method, headers=headers, data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return {"status_code": e.code, "body": e.read().decode(errors="replace")[:500]}


def signup(name):
    r = api("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": name})
    assert "token" in r, r
    return r["token"]


def until(what, secs=30, every=1):
    """Waits for `what()` to be true, and returns it."""
    end = time.time() + secs
    while time.time() < end:
        got = what()
        if got:
            return got
        time.sleep(every)
    return None


def service(name):
    """Android's notes on one of the app's background services, or "" when it isn't in the foreground."""
    out = sh(f"dumpsys activity services {APP}")
    for part in out.split("* ServiceRecord")[1:]:
        if f"KeepAliveService${name}" in part and "isForeground=true" in part:
            return part
    return ""


def notifications():
    return sh("dumpsys notification --noredact")


def push(**data):
    """What Google's own service on the phone does when a push arrives."""
    extras = " ".join(f"--es {k} '{v}'" for k, v in data.items())
    return sh(
        "am broadcast -a com.google.android.c2dm.intent.RECEIVE --receiver-foreground "
        f"-n {APP}/com.google.firebase.iid.FirebaseInstanceIdReceiver --es from 1 --es google.message_id {uuid.uuid4().hex} {extras}"
    )


def posts():
    return [i["post"] for i in api("GET", f"/users/{ME}/posts", token=token).get("items", []) if i.get("post")]


def server_field():
    wait("Connect to Human", secs=120)
    return fields()[0]


def ring(kind="audio"):
    c = api("POST", f"/conversations/{chat}/calls", {"kind": kind, "client_id": "tab-friend"}, friend)
    assert "id" in c, c
    return c["id"]


def status(call_id):
    return api("GET", f"/calls/{call_id}", token=friend).get("status")


def tap_in_notification(button):
    sh("cmd statusbar expand-notifications")
    time.sleep(2)
    shot("notifications")
    tap(button)
    sh("cmd statusbar collapse")


def share(args):
    # Not as root: Android never lets root pass on access to a file.
    out = sh(f"su shell am start -W {args} -n {APP}/.MainActivity")
    if "Error" in out or "Exception" in out:
        fail("share to the app", out)


def share_file(path, mime, table):
    """Puts a file on the phone and shares it the way a gallery app does."""
    name = os.path.basename(path)
    folder = "Movies" if table == "video" else "Pictures"
    adb("push", path, f"/sdcard/{folder}/{name}")
    sh(f"content call --uri content://media --method scan_file --arg /storage/emulated/0/{folder}/{name}")

    def row():
        return re.search(r"_id=(\d+)", sh(f"content query --uri content://media/external/{table}/media --projection _id --where \"_display_name='{name}'\""))

    found = until(row, 20)
    if not found:
        fail(f"find {name} on the phone")
    uri = f"content://media/external/{table}/media/{found.group(1)}"
    # Between apps, Android itself passes on access to what's in EXTRA_STREAM. "am" only does so for the -d address.
    share(f"-a android.intent.action.SEND -d {uri} -t {mime} --eu android.intent.extra.STREAM {uri} --grant-read-uri-permission")


# ---------------------------------------------------------------- set up
prepare()
sdk = int(sh("getprop ro.build.version.sdk"))
web_view = int(re.search(r"(\d+)\.", sh("dumpsys webviewupdate | grep 'Current WebView package'")).group(1))
start()
if web_view < 107:
    check("an outdated web view says what to update", wait("Update Android System WebView", secs=90))
    finish()
    raise SystemExit

if sdk >= 37:
    # Android 17 guards the home network, and an emulator's way to its computer counts as one.
    type_into(server_field(), "10.0.2.2:8080")
    hide_keyboard()
    tap("^Connect$")
    check("Android asks before reaching the home network", wait("(?i)local network|nearby|devices on", secs=30))
    tap("^Allow$")
    check("and then the server opens", wait("Log in", secs=90))
    sh(f"pm clear {APP}")

for p in ["RECORD_AUDIO", "CAMERA"] + (["POST_NOTIFICATIONS"] if sdk >= 33 else []):
    sh(f"pm grant {APP} android.permission.{p}")
# Web pages may only use the microphone on https or on this very device, so make the server look local.
adb("reverse", "tcp:8080", "tcp:8080")
token, friend = signup(ME), signup(FRIEND)
api("POST", f"/users/{FRIEND}/follow", token=token)
api("POST", f"/users/{ME}/follow", token=friend)
r = api("POST", "/conversations", {"usernames": [ME]}, friend)
chat = r.get("id")
assert chat, r

start()
type_into(server_field(), "localhost:8080")
hide_keyboard()
tap("^Connect$")
wait("Log in", secs=90)
tap("^Log in$")
wait("Username or email")
type_into(fields()[0], ME)
type_into(fields()[1], "password123")
sh("input keyevent KEYCODE_ENTER")
check("signing in with a password", wait("(?i)^settings$", secs=60))

# ---------------------------------------------------------------- sharing from other apps
@section
def share_a_link():
    share(r"-a android.intent.action.SEND -t text/plain --es android.intent.extra.SUBJECT Slow-bread --es android.intent.extra.TEXT 'https://example.com/bread'")
    check("a shared link opens a new post with it", wait("example.com/bread") and find("New words"))
    hide_keyboard()
    check("and it posts", press("^Post$", lambda: any("example.com/bread" in (p.get("caption") or "") for p in posts()), cls="Button"))


@section
def share_a_photo():
    share_file(os.path.join(HERE, "..", "web", "assets", "splash.png"), "image/png", "images")
    check("a shared photo opens a new post", wait("New post", secs=60))
    shot("shared-photo")
    check("and it posts too", press("^Share$", lambda: any(p.get("kind") == "photo" for p in posts()), cls="Button", last=True))


# ---------------------------------------------------------------- an upload that goes on
@section
def upload_in_background():
    # A real clip with a lot of padding behind it: big enough to still be uploading after leaving the app.
    big = "/tmp/human-big-clip.mp4"
    size = 250 * 1024 * 1024  # a page may keep about 6% of the phone's storage, and a virtual phone is small
    with open(os.path.join(HERE, "fixtures", "clip.mp4"), "rb") as f, open(big, "wb") as out:
        out.write(f.read())
        out.write(size.to_bytes(4, "big") + b"free")
        out.truncate(out.tell() + size - 8)
    share_file(big, "video/mp4", "video")
    uploading = until(lambda: service("Upload"), 90, 0.3)
    # Holds the server still, so the upload can't be over before we've looked.
    subprocess.run(["docker", "compose", "pause", "web"], cwd=os.path.join(HERE, ".."), check=True)
    try:
        check("an upload keeps the app going", uploading)
        sh("input keyevent KEYCODE_HOME")
        time.sleep(5)
        check("it goes on after leaving the app", front() != APP and service("Upload"), front())
    finally:
        subprocess.run(["docker", "compose", "unpause", "web"], cwd=os.path.join(HERE, ".."), check=True)
    check("and says when it's done", until(lambda: "Upload finished" in notifications(), 180))
    check("without staying around", not service("Upload") and "|7003|" not in sh("cmd notification list"))
    start()
    wait("New post")
    shot("after-upload")
    tap("^Close$")
    tap("^Discard$")


# ---------------------------------------------------------------- a post that survives the app closing
@section
def unfinished_post():
    before = len(posts())
    share_file(os.path.join(HERE, "..", "web", "e2e", "fixtures", "photo.jpg"), "image/jpeg", "images")
    check("another photo opens a new post", wait("New post", secs=60))
    time.sleep(8)
    for pid in sh(f"pidof {APP}").split():
        sh(f"kill -9 {pid}")
    time.sleep(3)
    start()
    check("a post the phone closed is offered again", wait("You have an unfinished post", secs=60))
    tap("^Carry on$")
    check("and it can still be posted", press("^Share$", lambda: len(posts()) > before, cls="Button", last=True))


# ---------------------------------------------------------------- staying connected without Firebase
@section
def stay_connected():
    tap("(?i)^settings$")
    tap("^Notifications$", cls="Button")
    tap("Stay connected in the background", cls="CheckBox")
    if wait("(?i)always run|battery", secs=15) and front() != APP:
        shot("battery-question")
        tap("(?i)^allow$")
    check("the app can stay connected", until(lambda: service("Standby"), 20))
    check("Android won't cut it off", APP in sh("dumpsys deviceidle whitelist"))
    shot("settings-standby")
    sh("input keyevent KEYCODE_HOME")
    time.sleep(20)
    api("POST", f"/conversations/{chat}/messages", {"kind": "text", "body": "hello"}, friend)
    check("a message arrives as a notification", until(lambda: "Sent you a message" in notifications(), 40))


# ---------------------------------------------------------------- a call on a locked phone
@section
def call_on_locked_phone():
    sh("input keyevent KEYCODE_SLEEP")
    time.sleep(3)
    call_id = ring()
    check("a call lights up the locked phone", wait("Incoming voice call", secs=30) and find("^Answer$"))
    tap("^Answer$")
    check("answering connects it", until(lambda: status(call_id) == "active", 40), status(call_id))
    note = until(lambda: service("Call"), 20)
    check("the call may use the microphone in the background", note and front() == APP, front())
    shot("in-call")
    if wait("^Speaker$", secs=10):
        loud = lambda: any("Speaker" in labels(n) and n.get("checked") == "true" for n in nodes())  # noqa: E731
        check("a voice call starts at the ear", not loud())
        check("the speaker can be turned on", press("^Speaker$", loud))
        shot("speaker-on")
        check("and off again", press("^Speaker$", lambda: not loud()))
    else:
        print("      (nothing to choose between: this virtual phone has only a speaker)")
    sh("input keyevent KEYCODE_HOME")
    time.sleep(5)
    check("and goes on when the app leaves the screen", service("Call") and status(call_id) == "active", status(call_id))
    mic = sh(f"cmd appops get {APP} RECORD_AUDIO")
    print("      microphone:", mic)
    check("with the microphone on", "running" in mic, mic)
    api("POST", f"/calls/{call_id}/end", token=friend)
    check("the caller hanging up lets go of the microphone", until(lambda: not service("Call"), 15))


# ---------------------------------------------------------------- hanging up from the notification
@section
def hang_up_from_notification():
    # The caller here is only a script, so the app gives up connecting after 40 seconds. Be quick.
    sh("input keyevent KEYCODE_HOME")
    call_id = ring()
    tap_in_notification("^Answer$")
    check("answering from the notification connects it", until(lambda: status(call_id) == "active", 30), status(call_id))
    check("and shows the call in a notification", until(lambda: service("Call") and "|7002|" in sh("cmd notification list"), 10))
    sh("input keyevent KEYCODE_HOME")
    tap_red_in_notifications()
    sh("cmd statusbar collapse")
    check("hanging up from the notification ends it", until(lambda: status(call_id) == "ended", 20), status(call_id))
    check("and lets go of the microphone", until(lambda: not service("Call"), 15))


# ---------------------------------------------------------------- declining from the notification
@section
def decline_from_notification():
    sh("input keyevent KEYCODE_HOME")
    call_id = ring("video")
    check("a call rings while using another app", until(lambda: "Incoming video call" in notifications(), 30))
    shot("heads-up")
    tap_in_notification("(?i)^decline$")
    check("declining tells the caller", until(lambda: status(call_id) == "declined", 20), status(call_id))


# ---------------------------------------------------------------- a call while the app is closed
@section
def call_while_closed():
    start()
    wait("(?i)^settings$|^Stay connected")
    sh(f"am stack list > /dev/null; am kill {APP}")
    sh("input keyevent KEYCODE_HOME")
    for pid in sh(f"pidof {APP}").split():
        sh(f"kill -9 {pid}")
    time.sleep(3)
    gone = sh(f"pidof {APP}")
    sh("input keyevent KEYCODE_SLEEP")
    time.sleep(2)
    call_id = ring()
    print("     ", push(type="call", call=call_id, conversation=chat, name=f"@{FRIEND}", video="false", group="false", decline=""))
    check("a push rings while the app is closed", not gone and wait("Incoming voice call", secs=30), gone)
    push(type="call_over", call=call_id)
    check("and stops when the caller gives up", until(lambda: not find("Incoming voice call"), 20))
    api("POST", f"/calls/{call_id}/end", token=friend)
    call_id = ring()
    push(type="call", call=call_id, conversation=chat, name=f"@{FRIEND}", video="false", group="false", decline="")
    tap_in_notification("^Answer$")
    check("answering opens the app and connects", until(lambda: status(call_id) == "active", 60), status(call_id))
    api("POST", f"/calls/{call_id}/end", token=friend)

    # What Android does by itself when the app dies just as a call starts: the call's service again, without the page.
    for pid in sh(f"pidof {APP}").split():
        sh(f"kill -9 {pid}")
    sh("input keyevent KEYCODE_HOME")
    time.sleep(3)
    print("     ", sh(f"am startservice -n '{APP}/.KeepAliveService$Call' --es title '@{FRIEND}'"))
    time.sleep(3)
    check("no call is shown without the app", "KeepAliveService$Call" not in sh(f"dumpsys activity services {APP}"))


# ---------------------------------------------------------------- answering a message from its notification
@section
def reply_from_notification():
    for pid in sh(f"pidof {APP}").split():
        sh(f"kill -9 {pid}")
    sh("input keyevent KEYCODE_HOME")
    time.sleep(3)
    push(type="message", conversation=chat, title=f"@{FRIEND}", body="Sent you a message")
    check("a push about a message shows while the app is closed", until(lambda: f"chat-{chat}" in notifications(), 30))
    sh("cmd statusbar expand-notifications")
    time.sleep(2)
    if not find("(?i)^reply$"):
        # Folded up: a notification only has its buttons when it's open.
        tap("^Sent you a message$")
    tap("(?i)^reply$")
    time.sleep(2)

    def in_box():
        return next((n.get("text", "").strip() for n in nodes() if n.get("class", "").endswith("EditText")), "")

    def settled():
        now = in_box()
        return now if now != empty and now == in_box() else None

    empty = in_box()  # nothing, or its hint
    sh("input text On%smy%sway")
    # A busy emulator drops or repeats keys here ("Omy way"), so go by what the box says.
    typed = until(settled, 30)
    check("a reply can be typed in the notification", typed, [labels(n) for n in nodes()])
    shot("typed-reply")
    tap("(?i)^send$")

    def last():
        return api("GET", f"/conversations/{chat}/messages", token=friend).get("items", [{}])[0]

    check("the reply is sent without opening the app", until(lambda: (last().get("body") or "") == typed or last().get("encrypted"), 90), last())
    check("and the notification goes away", until(lambda: f"chat-{chat}" not in sh("cmd notification list"), 20))
    check("with nothing left running", until(lambda: "ReplyService" not in sh(f"dumpsys activity services {APP}"), 20))


finish()
