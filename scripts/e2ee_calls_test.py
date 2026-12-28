"""End-to-end check of encrypted direct messages and voice/video call signaling.

Usage: python scripts/e2ee_calls_test.py [base_url]
Defaults to http://localhost:8080 (the Docker stack). Needs DEV_MODE=true and
ADMIN_EMAILS including admin@test.com. Uses only the standard library; the live checks
also use the `websockets` package when it is installed.

The server never sees plaintext or private keys, so this checks the server's rules
(who gets which sealed copy, when a device list is stale, call ringing and relaying)
with random bytes standing in for real libsodium keys and ciphertext.
"""
import asyncio
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8080").rstrip("/")
RUN = uuid.uuid4().hex[:6]
passed = 0


def call(method, path, body=None, token=None, key=None):
    headers = {"X-Request-Key": key} if key else {}
    data = None
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    for attempt in range(8):
        req = urllib.request.Request(f"{BASE}/api{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            text = e.read()
            try:
                return e.code, json.loads(text or b"{}")
            except ValueError:
                if e.code == 429:  # nginx's per-address limit; wait for it to refill
                    time.sleep(0.5 * (attempt + 1))
                    continue
                raise
    raise RuntimeError(f"{method} {path} kept hitting the proxy rate limit")


def check(name, cond, detail=""):
    global passed
    if not cond:
        print(f"FAIL  {name} {json.dumps(detail, default=str)[:600]}")
        sys.exit(1)
    passed += 1
    print(f"ok    {name}")


def signup(name):
    s, r = call("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": name.title()})
    assert s == 200, r
    return r["token"]


def admin_token():
    s, r = call("POST", "/auth/login", {"identifier": "admin@test.com", "password": "password123"})
    if s == 200:
        return r["token"]
    s, r = call("POST", "/auth/register", {"email": "admin@test.com", "password": "password123", "username": f"admin_{RUN}", "display_name": "Admin"})
    assert s == 200, r
    token = r["dev_email_link"].split("token=")[1]
    s, v = call("POST", "/auth/email/verify", {"token": token})
    assert s == 200, v
    return r["token"]


def b64(n):
    return base64.b64encode(os.urandom(n)).decode()


def seal_for(devices):
    return [{"device_id": d, "nonce": b64(24), "ciphertext": b64(60)} for d in devices]


alice, bob, carol = f"ea_{RUN}", f"eb_{RUN}", f"ec_{RUN}"
A, B, C = signup(alice), signup(bob), signup(carol)
ADMIN = admin_token()
s, me_a = call("GET", "/me", token=A)
s, me_b = call("GET", "/me", token=B)
s, dm = call("POST", "/conversations", {"usernames": [bob]}, A)

# ---------------------------------------------------------------- device keys
s, r = call("POST", "/e2ee/devices", {"public_key": "short"}, A)
check("a malformed public key is refused", s == 400, r)
s, a1 = call("POST", "/e2ee/devices", {"public_key": b64(32), "label": "Chrome on Mac"}, A)
check("register a device key", s == 200 and a1["id"], a1)
s, r = call("GET", f"/conversations/{dm['id']}/keys", token=A)
check("not end to end until both people have a key", s == 200 and r["end_to_end"] is False, r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for([a1["id"]])}, A)
check("can't seal for a chat that isn't encrypted yet", s == 409, r)
s, early = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "from before"}, A)
check("until then messages are readable", s == 200 and not early["encrypted"], early)
s, r = call("PUT", f"/messages/{early['id']}/reaction", {"emoji": "👍"}, B)
check("and reactions too", s == 200 and r["reactions"][0]["emoji"] == "👍", r)
s, b1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, B)
s, b2 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, B)
s, keys = call("GET", f"/conversations/{dm['id']}/keys", token=B)
mine = next(m for m in keys["members"] if m["user_id"] == me_b["id"])
check("keys list every device of both people", keys["end_to_end"] and len(mine["devices"]) == 2, keys)
s, r = call("GET", f"/conversations/{dm['id']}/keys", token=C)
check("outsiders can't read a chat's keys", s == 404, r)
s, r = call("POST", f"/e2ee/devices/{a1['id']}/seen", token=A)
check("a device checks in", s == 200, r)
s, r = call("POST", f"/e2ee/devices/{a1['id']}/seen", token=B)
check("only for your own device", s == 404, r)

# ---------------------------------------------------------------- sealed messages
all_devices = [a1["id"], b1["id"], b2["id"]]
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for([a1["id"], b1["id"]])}, A)
check("sealing for too few devices is refused", s == 409 and r["error"] == "keys_changed", r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "hello", "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A)
check("a sealed message can't also carry plain text", s == 400, r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": b1["id"], "envelopes": seal_for(all_devices)}, A)
check("you can only seal from your own device", s == 409, r)
bad = seal_for(all_devices)
bad[0]["nonce"] = b64(12)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": bad}, A)
check("a wrong-size nonce is refused", s == 400, r)
env = seal_for(all_devices)
s, m = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": env}, A)
check("send a sealed message", s == 200 and m["encrypted"] and m["body"] == "" and m["sender_device"] == a1["id"], m)
check("the sender gets back only their own sealed copy", [e["device_id"] for e in m["envelopes"]] == [a1["id"]], m)
s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
got = hist["items"][0]
check("the other person gets one copy per device of theirs", sorted(e["device_id"] for e in got["envelopes"]) == sorted([b1["id"], b2["id"]]), got)
check("and the sender's public key to open them", got["sender_key"] and got["encrypted"], got)
check("the server stored ciphertext as sent", next(e for e in got["envelopes"] if e["device_id"] == b1["id"])["ciphertext"] == env[1]["ciphertext"], got)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "sticker", "body": "", "sticker_id": str(uuid.uuid4()), "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A)
check("image stickers aren't sealed", s == 400, r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "readable"}, A)
check("a readable message is refused in an encrypted chat", s == 409 and r["error"] == "keys_changed", r)
s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
check("and nothing of it is kept", not any(x["body"] == "readable" for x in hist["items"]), hist)

# The same key is the same message, also where the answers kept in Redis don't reach (they're kept
# by address, and an id in capitals is another address).
once = str(uuid.uuid4())
again = [call("POST", f"/conversations/{i}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A, key=once) for i in (dm["id"], dm["id"], dm["id"].upper())]
check("sent three times with one key, it's one message", all(s == 200 for s, _ in again) and len({r["id"] for _, r in again}) == 1, again)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": b1["id"], "envelopes": seal_for(all_devices)}, B, key=once)
check("someone else's message with that key is their own", s == 200 and r["id"] != again[0][1]["id"], r)
s, reply = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "reply_to": m["id"], "sender_device": b1["id"], "envelopes": seal_for(all_devices)}, B)
check("reply to a sealed message, sealed", s == 200 and reply["reply_to"]["encrypted"] and reply["reply_to"]["body"] == "", reply)

# Reactions are sealed as well.
like = f"/messages/{reply['id']}/reaction"
renv = seal_for(all_devices)
s, r = call("PUT", like, {"sender_device": a1["id"], "envelopes": renv}, A)
check("send a sealed reaction", s == 200 and r["reactions"][0]["encrypted"] and r["reactions"][0]["emoji"] == "", r)
check("you get back only your own copy of it", [e["device_id"] for e in r["reactions"][0]["envelopes"]] == [a1["id"]], r)
s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
got = next(x for x in hist["items"] if x["id"] == reply["id"])["reactions"]
check("the other person gets theirs, with the key to open it", sorted(e["device_id"] for e in got[0]["envelopes"]) == sorted([b1["id"], b2["id"]]) and got[0]["sender_key"], got)
s, r = call("PUT", like, {"emoji": "👍", "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A)
check("a sealed reaction can't also name its emoji", s == 400, r)
s, r = call("PUT", like, {"sender_device": a1["id"], "envelopes": seal_for([a1["id"], b1["id"]])}, A)
check("a reaction sealed for too few devices is refused", s == 409 and r["error"] == "keys_changed", r)
s, r = call("PUT", like, {"sender_device": b1["id"], "envelopes": seal_for(all_devices)}, A)
check("nor from someone else's device", s == 409, r)
s, r = call("PUT", like, {"emoji": "👍"}, A)
check("a readable reaction is refused", s == 409 and r["error"] == "keys_changed", r)
s, r = call("PUT", f"/messages/{early['id']}/reaction", {"sender_device": b1["id"], "envelopes": seal_for(all_devices)}, B)
check("a sealed reaction replaces a readable one from before", s == 200 and len(r["reactions"]) == 1 and r["reactions"][0]["emoji"] == "" and len(r["reactions"][0]["envelopes"]) == 2, r)
s, r = call("DELETE", f"/messages/{reply['id']}", token=B)
s, r = call("POST", f"/messages/{reply['id']}/restore", token=B)
check("undoing an unsend brings the reaction back", s == 200 and len(r["reactions"]) == 1 and r["reactions"][0]["envelopes"], r)
s, r = call("DELETE", like, token=A)
check("take a sealed reaction back", s == 200 and r["reactions"] == [], r)

# A removed device stops getting new messages.
s, r = call("DELETE", f"/e2ee/devices/{b2['id']}", token=B)
check("remove a device key", s == 200, r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A)
check("sealing for a removed device is refused", s == 409, r)
s, keys = call("GET", f"/conversations/{dm['id']}/keys", token=A)
bobs = next(x for x in keys["members"] if x["user_id"] == me_b["id"])
check("the chat is known to have been encrypted", keys["was_encrypted"] is True, keys)
check("the removed key moves to past devices", [d["id"] for d in bobs["devices"]] == [b1["id"]] and [d["id"] for d in bobs["past_devices"]] == [b2["id"]], bobs)
s, r = call("POST", f"/e2ee/devices/{b2['id']}/seen", token=B)
check("a removed device learns it must make a new key", s == 404, r)

# Unsending deletes the sealed copies.
s, r = call("DELETE", f"/messages/{m['id']}", token=A)
s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
gone = next(x for x in hist["items"] if x["id"] == m["id"])
check("unsent sealed messages lose their ciphertext", gone["deleted"] and "envelopes" not in gone, gone)

check("keys don't tell others which browser you use or when", all(set(d) == {"id", "public_key"} for m in keys["members"] for d in m["devices"] + m["past_devices"]), keys)

# ---------------------------------------------------------------- group chats
def sealed(kind, devices, sender, **more):
    return {"kind": kind, "body": "", "sender_device": sender, "envelopes": seal_for(devices), "sealed": {"nonce": b64(24), "ciphertext": b64(176)}, **more}


s, grp = call("POST", "/conversations", {"usernames": [bob, carol], "title": "trio"}, A)
G = f"/conversations/{grp['id']}"
s, r = call("GET", f"{G}/keys", token=A)
check("a group isn't encrypted until everyone has a key", s == 200 and r["end_to_end"] is False and r["is_group"], r)
s, r = call("POST", f"{G}/messages", sealed("text", [a1["id"], b1["id"]], a1["id"]), A)
check("sealing before that is refused", s == 409, r)
s, c1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, C)
s, r = call("GET", f"{G}/keys", token=A)
check("it turns on once the last person has one", r["end_to_end"] is True, r)
trio = [a1["id"], b1["id"], c1["id"]]
s, r = call("POST", f"{G}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for(trio)}, A)
check("groups need the shared encrypted body", s == 400, r)
s, r = call("POST", f"{G}/messages", sealed("text", trio[:2], a1["id"]), A)
check("leaving someone out of a group message is refused", s == 409 and r["error"] == "keys_changed", r)
want = sealed("text", trio, a1["id"])
s, gm = call("POST", f"{G}/messages", want, A)
check("send a sealed group message", s == 200 and gm["encrypted"] and gm["body"] == "" and gm["sealed"] == want["sealed"], gm)
s, hist = call("GET", f"{G}/messages", token=C)
got = hist["items"][0]
check("each member gets the body and only their own key", got["sealed"] == want["sealed"] and [e["device_id"] for e in got["envelopes"]] == [c1["id"]], got)

# Someone added without a key doesn't turn encryption off.
dave = f"ed_{RUN}"
D = signup(dave)
call("POST", f"{G}/members", {"usernames": [dave]}, A)
s, r = call("GET", f"{G}/keys", token=A)
check("a new member without a key doesn't switch it off", r["end_to_end"] is True and len(r["members"]) == 4, r)
s, r = call("POST", f"{G}/messages", sealed("text", trio, a1["id"]), A)
check("messages go to those who have keys", s == 200, r)
s, d1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, D)
s, r = call("POST", f"{G}/messages", sealed("text", trio, a1["id"]), A)
check("and must include them once they have one", s == 409, r)
s, hist = call("GET", f"{G}/messages", token=D)
check("new members get no keys to earlier messages", all("envelopes" not in m for m in hist["items"] if m["encrypted"]), hist)
s, r = call("POST", f"{G}/messages", sealed("text", trio + [d1["id"]], d1["id"]), D)
check("the new member can write", s == 200, r)
s, r = call("DELETE", f"{G}/members/{dave}", token=A)
s, r = call("GET", f"{G}/keys", token=A)
gone = [m for m in r["members"] if m.get("former")]
check("someone who left keeps only past keys, so their messages still open", len(gone) == 1 and gone[0]["devices"] == [] and [d["id"] for d in gone[0]["past_devices"]] == [d1["id"]], r)
s, r = call("POST", f"{G}/messages", sealed("text", trio + [d1["id"]], a1["id"]), A)
check("sealing for someone who left is refused", s == 409, r)

# People who left keep their past keys, also when all they did was react.
erin = f"ee_{RUN}"
E = signup(erin)
call("POST", f"{G}/members", {"usernames": [erin]}, A)
s, e1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, E)
s, r = call("PUT", f"/messages/{gm['id']}/reaction", {"sender_device": e1["id"], "envelopes": seal_for(trio + [e1["id"]])}, E)
check("react in a group", s == 200, r)
call("DELETE", f"{G}/members/{erin}", token=A)
s, r = call("GET", f"{G}/keys", token=A)
check("someone who only reacted and left keeps past keys too", any(m.get("former") and [d["id"] for d in m["past_devices"]] == [e1["id"]] for m in r["members"]), r)

# ---------------------------------------------------------------- shared posts
s, post = call("POST", "/posts", {"kind": "text", "caption": "Rye, day three", "media_ids": []}, B)
s, r = call("POST", f"{G}/messages", sealed("post", trio, a1["id"], post_id=post["id"]), A)
check("a sealed shared post can't name the post in the clear", s == 400, r)
s, r = call("POST", f"{G}/messages", sealed("post", trio, a1["id"]), A)
check("send a sealed shared post", s == 200 and r["encrypted"] and r["post"] is None and post["id"] not in json.dumps(r), r)
newcomer = f"ef_{RUN}"
F = signup(newcomer)
s, open_dm = call("POST", "/conversations", {"usernames": [newcomer]}, A)
s, r = call("POST", f"/posts/{post['id']}/share", {"method": "dm", "conversation_ids": [open_dm["id"], grp["id"]], "note": "look"}, A)
check("the server doesn't share a readable post into an encrypted chat", s == 409 and r["error"] == "keys_changed", r)
s, hist = call("GET", f"/conversations/{open_dm['id']}/messages", token=F)
check("nor into only some of the chats", s == 200 and hist["items"] == [], hist)
s, r = call("POST", f"/posts/{post['id']}/share", {"method": "dm", "conversation_ids": [open_dm["id"]]}, A)
check("where not everyone has a key it still does", s == 200 and r["sent_to"] == 1, r)
s, r = call("POST", "/messages/shared", {"posts": [post["id"]], "stories": []}, C)
check("the reader's app looks the post up", s == 200 and [p["caption"] for p in r["posts"]] == ["Rye, day three"], r)
s, r = call("POST", "/messages/shared", {"stories": [post["id"]]}, C)
check("a story that isn't there is said to be unavailable", s == 200 and r["stories"] == [{"id": post["id"], "expired": True, "unavailable": True}], r)
call("PATCH", "/me", {"is_private": True}, B)
s, r = call("POST", "/messages/shared", {"posts": [post["id"]]}, C)
check("sharing a post doesn't get around a private account", s == 200 and r["posts"] == [], r)
call("PATCH", "/me", {"is_private": False}, B)
s, r = call("POST", "/messages/shared", {"posts": [str(uuid.uuid4()) for _ in range(201)]}, C)
check("not too many at once", s == 400, r)

# ---------------------------------------------------------------- encrypted files
def upload_sealed(data, token):
    mark = uuid.uuid4().hex
    body = f"--{mark}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\nContent-Type: application/octet-stream\r\n\r\n".encode() + data + f"\r\n--{mark}--\r\n".encode()
    req = urllib.request.Request(f"{BASE}/api/media/sealed", data=body, method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": f"multipart/form-data; boundary={mark}"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


secret = os.urandom(5000)
s, f = upload_sealed(secret, A)
check("upload an encrypted file", s == 200 and "/sealed/" in f["url"], f)
s, r = upload_sealed(b"", A)
check("an empty file is refused", s == 400, r)
s, r = call("POST", f"{G}/messages", sealed("image", trio, a1["id"]), A)
check("a sealed photo needs its file", s == 400, r)
s, r = call("POST", f"{G}/messages", sealed("image", trio, b1["id"], file_id=f["id"]), B)
check("you can't attach someone else's file", s == 400, r)
s, r = call("POST", f"{G}/messages", {"kind": "image", "body": "", "file_id": f["id"]}, A)
check("an encrypted file needs a sealed message", s == 400, r)
s, r = call("POST", f"{G}/messages", sealed("gif", trio, a1["id"], gif_url="/media/gifs/lol.gif"), A)
check("a sealed GIF can't name itself in the clear", s == 400, r)
s, pic = call("POST", f"{G}/messages", sealed("image", trio, a1["id"], file_id=f["id"]), A)
check("send a sealed photo", s == 200 and pic["encrypted"] and pic["attachment_url"] == f["url"], pic)
s, r = call("POST", f"{G}/messages", sealed("image", trio, a1["id"], file_id=f["id"]), A)
check("a file goes into one message only", s == 400, r)
s, r = call("GET", f"{G}/media", token=B)
check("shared media lists sealed photos with what's needed to open them", r["items"][0]["message"]["sealed"] == pic["sealed"], r)
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [f["id"]], "caption": ""}, A)
check("an encrypted file can't become a post", s >= 400, r)


def stored(url):
    try:
        with urllib.request.urlopen(url if url.startswith("http") else BASE + url, timeout=10) as r:
            return r.read()
    except urllib.error.HTTPError:
        return None


check("storage holds exactly the bytes sent", stored(f["url"]) == secret)
call("DELETE", f"/messages/{pic['id']}", token=A)
s, r = call("GET", f"{G}/messages", token=B)
hidden = next(m for m in r["items"] if m["id"] == pic["id"])
check("an unsent photo is hidden at once", hidden["deleted"] and not hidden["attachment_url"] and "sealed" not in hidden and "envelopes" not in hidden, hidden)
s, back = call("POST", f"/messages/{pic['id']}/restore", token=A)
s, r = call("GET", f"{G}/messages", token=B)
again = next(m for m in r["items"] if m["id"] == pic["id"])
check("undo brings back everything needed to open it", again["sealed"] == pic["sealed"] and again["envelopes"] and stored(f["url"]) == secret, again)
call("DELETE", f"/messages/{pic['id']}", token=A)
unsent_at = time.time()  # checked at the end: the file goes once it's too late to undo

# Moderators see that a reported message is encrypted, plus what the reporter shared.
s, r = call("POST", "/reports", {"target_type": "message", "target_id": reply["id"], "reason": "harassment", "details": "every day", "shared_text": "go away"}, A)
s, reps = call("GET", "/admin/reports", token=ADMIN)
rep = next((x for x in reps if x["target_id"] == reply["id"]), None)
check("reports on sealed messages say they're encrypted", rep and "End-to-end encrypted" in rep["preview"], rep)
check("words without a key are marked as not proven", rep["proof"] == "unproven" and rep["evidence"]["body"] == "go away" and rep["details"] == "every day", rep)
s, fake = call("POST", f"{G}/messages", sealed("text", trio, a1["id"]), A)
call("POST", "/reports", {"target_type": "message", "target_id": fake["id"], "reason": "hate", "message_key": b64(32), "shared_text": "something awful"}, B)
s, reps = call("GET", "/admin/reports", token=ADMIN)
rep = next((x for x in reps if x["target_id"] == fake["id"]), None)
check("a made-up key is caught", rep and rep["proof"] == "mismatch" and rep["evidence_file"] is None, rep)
# That a real key proves a message is checked in web/e2e/moderation.spec.js, with real encryption.

# ---------------------------------------------------------------- calls
s, ice = call("GET", "/calls/ice-servers", token=A)
turn = [x for x in ice["ice_servers"] if "username" in x]
check("ICE servers include STUN", s == 200 and any(str(u).startswith("stun:") for x in ice["ice_servers"] for u in x["urls"]), ice)
check("and a TURN login tied to the user", turn and turn[0]["username"].endswith(me_a["id"].replace("-", "")) and turn[0]["credential"], ice)
s, r = call("POST", f"/conversations/{grp['id']}/calls", {"kind": "video", "client_id": "tab-a"}, A)
check("a group can't be called like one person", s == 400, r)
s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "hologram", "client_id": "tab-a"}, A)
check("only voice or video", s == 400, r)


async def live(ws_token, client=""):
    import websockets

    s, t = call("POST", "/ws/ticket", token=ws_token)
    ws = await websockets.connect(BASE.replace("http", "ws", 1) + f"/api/ws?ticket={t['ticket']}&client={client}")
    await asyncio.wait_for(ws.recv(), 5)
    return ws


async def next_call_event(ws, event):
    while True:
        ev = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if ev["type"] == "call" and ev["event"] == event:
            return ev


async def calls():
    try:
        import websockets  # noqa: F401
    except ImportError:
        print("skip  live call checks (pip install websockets to run them)")
        websockets = None
    wa = await live(A) if websockets else None
    wb = await live(B) if websockets else None

    s, c = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "video", "client_id": "tab-a"}, A)
    check("start a video call", s == 200 and c["status"] == "ringing" and c["callee"]["username"] == bob, c)
    if wb:
        ev = await next_call_event(wb, "ring")
        check("the other person's app rings", ev["call"]["id"] == c["id"] and ev["call"]["caller"]["username"] == alice, ev)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a2"}, A)
    check("one call at a time", s == 409, r)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-a", "data": {"kind": "ice"}}, A)
    check("no signaling before the call is answered", s == 409, r)
    s, r = call("POST", f"/calls/{c['id']}/accept", {"client_id": "tab-x"}, A)
    check("the caller can't answer their own call", s == 409, r)
    s, r = call("GET", "/calls/active", token=B)
    check("a reloaded app finds the ringing call", r["call"] and r["call"]["id"] == c["id"], r)
    s, acc = call("POST", f"/calls/{c['id']}/accept", {"client_id": "tab-b"}, B)
    check("answer the call", s == 200 and acc["status"] == "active" and acc["callee_client"] == "tab-b", acc)
    if wa:
        ev = await next_call_event(wa, "accepted")
        check("the caller hears it was answered", ev["call"]["callee_client"] == "tab-b", ev)
    s, r = call("POST", f"/calls/{c['id']}/accept", {"client_id": "tab-b2"}, B)
    check("a call is answered once", s == 409, r)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-zz", "data": {"kind": "ice"}}, A)
    check("only the tab in the call can signal", s == 403, r)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-a", "data": {"kind": "sealed", "envelopes": []}}, A)
    check("the caller sends an offer", s == 200, r)
    if wb:
        ev = await next_call_event(wb, "signal")
        check("signaling reaches the answering tab untouched", ev["to_client"] == "tab-b" and ev["data"]["kind"] == "sealed", ev)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-b", "data": {"kind": "ice", "candidate": {"candidate": "x"}}}, B)
    if wa:
        ev = await next_call_event(wa, "signal")
        check("and back to the caller's tab", ev["to_client"] == "tab-a" and ev["data"]["kind"] == "ice", ev)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-a", "data": {"x": "y" * 40000}}, A)
    check("oversized signaling is refused", s == 400, r)
    s, r = call("POST", f"/calls/{c['id']}/signal", {"client_id": "tab-a", "data": {}}, C)
    check("outsiders can't touch a call", s == 404, r)
    s, r = call("POST", "/calls/decline", {"ticket": "0" * 64})
    check("a made-up ring ticket can't decline a call", s == 404, r)
    s, r = call("POST", f"/calls/{c['id']}/end", token=B)
    check("hang up", s == 200, r)
    if wa:
        ev = await next_call_event(wa, "ended")
        check("both sides hear the call ended", ev["status"] == "ended" and ev["call_id"] == c["id"], ev)
    s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=A)
    log = hist["items"][0]
    body = json.loads(log["body"])
    check("the call is logged in the chat", log["kind"] == "call" and body["kind"] == "video" and body["status"] == "ended", log)
    s, r = call("PUT", f"/messages/{log['id']}/reaction", {"emoji": "🔥"}, B)
    check("call log entries can't be reacted to", s == 404, r)

    # Declined, then busy.
    s, c2 = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-b"}, B)
    s, r = call("POST", f"/calls/{c2['id']}/decline", token=B)
    check("the caller can't decline", s == 400, r)
    s, r = call("POST", f"/calls/{c2['id']}/decline", token=A)
    check("decline a call", s == 200, r)
    s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=A)
    check("declined calls are logged", json.loads(hist["items"][0]["body"])["status"] == "declined", hist["items"][0])
    s, dm_ac = call("POST", "/conversations", {"usernames": [carol]}, A)
    s, c3 = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a"}, A)
    s, r = call("POST", f"/conversations/{dm_ac['id']}/calls", {"kind": "audio", "client_id": "tab-c"}, C)
    check("calling someone who's on a call says they're busy", s == 409 and "another call" in r["error"], r)
    s, r = call("POST", f"/calls/{c3['id']}/end", token=A)
    s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
    check("a call hung up before answering is missed", json.loads(hist["items"][0]["body"])["status"] == "missed", hist["items"][0])

    # Calling someone who is calling you picks up, and asking twice (a lost answer) changes nothing.
    s, c4 = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a"}, A)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a"}, A)
    check("starting a call twice from one tab is one call", r["id"] == c4["id"] and r["status"] == "ringing", r)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "video", "client_id": "tab-b"}, B)
    check("calling back while it rings answers it", r["id"] == c4["id"] and r["status"] == "active" and r["kind"] == "audio" and r["callee_client"] == "tab-b", r)
    s, r = call("POST", f"/calls/{c4['id']}/accept", {"client_id": "tab-b"}, B)
    check("answering twice from one tab is fine", s == 200 and r["status"] == "active", r)
    s, r = call("POST", f"/calls/{c4['id']}/accept", {"client_id": "tab-b2"}, B)
    check("but not from another tab", s == 409, r)
    call("POST", f"/calls/{c4['id']}/end", token=A)

    # Blocks stop calls.
    call("POST", f"/users/{alice}/block", token=B)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a"}, A)
    check("you can't call someone who blocked you", s == 403, r)
    call("DELETE", f"/users/{alice}/block", token=B)
    for w in (wa, wb):
        if w:
            await w.close()



def key_backup():
    """Rules of the encrypted key backup. The server only sees sealed keys, so random bytes do."""
    entry = lambda device, size=120: {"device_id": device, "sealed": b64(size), "mac": b64(32)}
    dee, eli = f"kd_{RUN}", f"ke_{RUN}"
    D, E = signup(dee), signup(eli)
    s, d1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, D)
    s, d2 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, D)
    s, e1 = call("POST", "/e2ee/devices", {"public_key": b64(32)}, E)
    s, r = call("GET", "/e2ee/backup", token=D)
    check("no backup to begin with", s == 200 and r["backup"] is None, r)
    s, r = call("POST", "/e2ee/backup", {"public_key": b64(31), "keys": [entry(d1["id"])]}, D)
    check("a malformed backup key is refused", s == 400, r)
    s, r = call("POST", "/e2ee/backup", {"public_key": b64(32), "keys": [entry(e1["id"])]}, D)
    check("you can't back up someone else's device", s == 400, r)
    s, r = call("POST", "/e2ee/backup", {"public_key": b64(32), "keys": [entry(d1["id"], 2000)]}, D)
    check("an oversized key is refused", s == 400, r)
    key = b64(32)
    s, b1 = call("POST", "/e2ee/backup", {"public_key": key, "keys": [entry(d1["id"])]}, D)
    check("start a backup", s == 200 and b1["id"], b1)
    s, r = call("POST", "/e2ee/backup", {"public_key": b64(32), "keys": [entry(d2["id"])]}, D)
    check("a second device can't replace it by accident", s == 409, r)
    s, r = call("POST", f"/e2ee/backup/{b1['id']}/keys", {"keys": [entry(d2["id"])]}, D)
    check("another device joins it", s == 200, r)
    s, r = call("POST", f"/e2ee/backup/{b1['id']}/keys", {"keys": [entry(e1["id"])]}, E)
    check("nobody else can add to it", s == 404, r)
    call("DELETE", f"/e2ee/devices/{d1['id']}", token=D)
    s, r = call("GET", "/e2ee/backup", token=D)
    check("a removed device's key stays in the backup", r["backup"]["public_key"] == key and [k["device_id"] for k in r["backup"]["keys"]] == [d1["id"], d2["id"]], r)
    s, r = call("GET", "/e2ee/backup", token=E)
    check("others don't see your backup", r["backup"] is None, r)
    s, r = call("DELETE", f"/e2ee/backup/{b1['id']}", token=E)
    check("or delete it", s == 404, r)
    s, b2 = call("POST", "/e2ee/backup", {"public_key": b64(32), "keys": [entry(d2["id"])], "replaces": b1["id"]}, D)
    check("a new code replaces the backup", s == 200 and b2["id"] != b1["id"], b2)
    s, r = call("POST", f"/e2ee/backup/{b1['id']}/keys", {"keys": [entry(d2["id"])]}, D)
    check("the old one is gone", s == 404, r)
    s, r = call("DELETE", f"/e2ee/backup/{b2['id']}", token=D)
    s, r = call("GET", "/e2ee/backup", token=D)
    check("turn the backup off", r["backup"] is None, r)


def device_links():
    """The server's part in approving a new device: it passes on notes it can't read."""
    gil, hal = f"kg_{RUN}l", f"kh_{RUN}"
    G1, H = signup(gil), signup(hal)
    s, old = call("POST", "/e2ee/devices", {"public_key": b64(32), "label": "Chrome on Mac"}, G1)
    s, new = call("POST", "/e2ee/devices", {"public_key": b64(32), "label": "Safari on iPhone"}, G1)
    s, r = call("POST", "/e2ee/links", {"side": "new"}, G1)
    check("a new device says which one it is", s == 400, r)
    s, r = call("POST", "/e2ee/links", {"side": "new", "device_id": new["id"]}, H)
    check("and can't be someone else's", s == 400, r)
    s, l1 = call("POST", "/e2ee/links", {"side": "new", "device_id": new["id"]}, G1)
    path = f"/e2ee/links/{l1['id']}"
    s, r = call("GET", path, token=G1)
    check("your other device sees what it would approve", s == 200 and r["label"] == "Safari on iPhone" and r["sealed"] is None, r)
    note = {"sealed": b64(500), "mac": b64(32)}
    check("nobody else can see or answer it", call("GET", path, token=H)[0] == 404 and call("POST", f"{path}/keys", note, H)[0] == 404)
    call("DELETE", path, token=H)
    s, r = call("POST", f"{path}/keys", {**note, "mac": b64(16)}, G1)
    check("malformed keys are refused", s == 400, r)
    s, r = call("POST", f"{path}/keys", {**note, "sealed": b64(60_000)}, G1)
    check("and oversized ones", s == 400, r)
    s, r = call("POST", f"{path}/keys", note, G1)
    s2, r2 = call("POST", f"{path}/keys", {"sealed": b64(500), "mac": b64(32)}, G1)
    s3, r3 = call("GET", path, token=G1)
    check("keys are passed on once, as sent", s == 200 and s2 == 409 and r3["sealed"] == note["sealed"] and r3["sealed_mac"] == note["mac"], [r, r2, r3])
    call("DELETE", path, token=G1)
    check("and are gone once picked up", call("GET", path, token=G1)[0] == 404)
    s, l2 = call("POST", "/e2ee/links", {"side": "old"}, G1)
    path = f"/e2ee/links/{l2['id']}"
    s, r = call("POST", f"{path}/keys", note, G1)
    check("nothing to seal for before the new device answered", s == 409, r)
    offer = {"device_id": new["id"], "public_key": b64(32), "mac": b64(32)}
    s, r = call("POST", f"{path}/offer", offer, G1)
    s2, r2 = call("POST", f"{path}/offer", {**offer, "public_key": b64(32)}, G1)
    s3, r3 = call("GET", path, token=G1)
    check("a second device can't take its place", s == 200 and s2 == 409 and r3["public_key"] == offer["public_key"] and r3["label"] == "Safari on iPhone", [r, r2, r3])


def history_and_search():
    """Opening a chat at one message, and the pages apps search through."""
    fay, gus = f"kf_{RUN}", f"kg_{RUN}"
    F, G = signup(fay), signup(gus)
    s, c = call("POST", "/conversations", {"usernames": [gus]}, F)
    path = f"/conversations/{c['id']}/messages"
    sent = [call("POST", path, {"kind": "text", "body": f"note {i}"}, F)[1]["id"] for i in range(100)]
    s, r = call("GET", f"{path}?around={sent[50]}", token=G)
    ids = [m["id"] for m in reversed(r["items"])]
    check("a chat opens around one message", ids == sent[11:91] and r["next_cursor"] and r["newer_cursor"], [len(ids), r["newer_cursor"]])
    s, n = call("GET", f"{path}?after={r['newer_cursor']}", token=G)
    check("and goes on to the newest", [m["id"] for m in reversed(n["items"])] == sent[91:] and n["newer_cursor"] is None, n["newer_cursor"])
    s, o = call("GET", f"{path}?before={r['next_cursor']}", token=G)
    check("and back to the first", [m["id"] for m in reversed(o["items"])] == sent[:11] and o["next_cursor"] is None, len(o["items"]))
    s, r = call("GET", f"{path}?around={m['id']}", token=G)
    check("not around another chat's message", s == 404, r)
    call("DELETE", f"/messages/{sent[99]}", token=F)
    s, r = call("GET", "/messages/searchable", token=G)
    check("searchable messages leave out unsent ones", [m["id"] for m in reversed(r["items"])] == sent[:99] and r["next_cursor"] is None, len(r["items"]))
    s, r = call("GET", f"/messages/searchable?conversation={dm['id']}", token=G)
    check("and chats you aren't in", r["items"] == [], r)
    s, r = call("GET", f"/messages/searchable?conversation={dm['id']}", token=B)
    got = [x for x in r["items"] if x["encrypted"]]
    check("encrypted ones come sealed, with your copies only", got and all(x["body"] == "" and x["sender_key"] and {e["device_id"] for e in x["envelopes"]} <= {b1["id"], b2["id"]} for x in got), r)


async def group_calls():
    """Who's in a group call, who it rings, and who may signal whom."""
    path = f"/conversations/{grp['id']}/group-call"
    ids = lambda c: [p["user"]["username"] for p in c["people"]]
    ringing = lambda c: sorted(u["username"] for u in c["ringing"])
    tab = lambda name, **more: {"kind": "video", "client_id": name, **more}
    try:
        import websockets  # noqa: F401

        wb = await live(B)
    except ImportError:
        wb = None

    async def update(ok):
        while wb:
            ev = json.loads(await asyncio.wait_for(wb.recv(), 5))
            if ev["type"] == "group_call" and ev["event"] == "update" and ok(ev["call"]):
                return ev["call"]

    s, r = call("GET", path, token=A)
    check("no group call to begin with", s == 200 and r["call"] is None, r)
    s, r = call("POST", f"/conversations/{dm['id']}/group-call", tab("g-a"), A)
    check("group calls are for groups", s == 400, r)
    s, r = call("POST", path, tab("g-d"), D)
    check("people outside the group can't call it", s == 404, r)
    s, g = call("POST", path, tab("g-a", cam=True), A)
    check("start a group call", s == 200 and ids(g) == [alice] and g["people"][0]["cam"] and ringing(g) == sorted([bob, carol]), g)
    if wb:
        c = await update(lambda c: c["id"] == g["id"])
        check("the group hears about it live", bob in ringing(c), c)
    call_path = f"/group-calls/{g['id']}"
    s, r = call("GET", "/group-calls/active", token=C)
    check("an app that just opened finds it ringing", [c["id"] for c in r["calls"]] == [g["id"]], r)
    s, r = call("POST", f"{call_path}/decline", token=C)
    s, r = call("GET", path, token=C)
    check("declining stops your ringing only", ringing(r["call"]) == [bob] and ids(r["call"]) == [alice], r)
    s, j = call("POST", path, {"kind": "audio", "client_id": "g-b"}, B)
    check("joining goes to the same call", s == 200 and j["id"] == g["id"] and j["kind"] == "video" and ids(j) == [alice, bob] and not j["ringing"], j)
    check("later people have higher numbers, and news is newer", j["people"][1]["seq"] > j["people"][0]["seq"] and j["rev"] > g["rev"], j)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "g-x"}, A)
    check("no second call while you're in one", s == 409, r)
    s, dm_c = call("POST", "/conversations", {"usernames": [bob]}, C)
    s, r = call("POST", f"/conversations/{dm_c['id']}/calls", {"kind": "audio", "client_id": "c-1"}, C)
    check("someone in a group call is busy", s == 409 and "another call" in r["error"], r)

    offer = {"client_id": "g-b", "to": "g-a", "data": {"kind": "sealed", "f": 1}}
    s, r = call("POST", f"{call_path}/signal", offer, B)
    check("people in the call can signal each other", s == 200, r)
    s, r = call("POST", f"{call_path}/signal", {**offer, "client_id": "g-c"}, C)
    check("people who aren't in it can't", s == 409, r)
    s, r = call("POST", f"{call_path}/signal", {**offer, "client_id": "g-a"}, B)
    check("nor from someone else's tab", s == 409, r)
    s, r = call("POST", f"{call_path}/signal", {**offer, "data": {"x": "y" * 40000}}, B)
    check("oversized group signaling is refused", s == 400, r)
    s, r = call("POST", f"{call_path}/signal", {"client_id": "g-a", "to": "g-b", "data": {"kind": "ice", "n": 1}}, A)
    while wb:
        ev = json.loads(await asyncio.wait_for(wb.recv(), 5))
        if ev["type"] == "group_call" and ev["event"] == "signal":
            check("a signal says who it's from, whatever it claims", ev["from"] == me_a["id"] and ev["from_client"] == "g-a" and ev["data"] == {"kind": "ice", "n": 1}, ev)
            break

    s, r = call("POST", f"{call_path}/state", {"client_id": "g-b", "mic": False, "cam": False}, B)
    s, r = call("GET", path, token=A)
    check("others see that you're muted", r["call"]["people"][1]["mic"] is False, r)
    s, moved = call("POST", path, tab("g-b2"), B)
    check("joining on another device moves you there", ids(moved) == [alice, bob] and moved["people"][1]["client_id"] == "g-b2" and moved["people"][1]["seq"] > j["people"][1]["seq"], moved)
    call("POST", f"{call_path}/leave", {"client_id": "g-b"}, B)
    s, r = call("POST", f"{call_path}/alive", {"client_id": "g-b2"}, B)
    check("the old device closing doesn't end it", s == 200 and r["in_call"], r)
    s, r = call("POST", f"{call_path}/alive", {"client_id": "g-b"}, B)
    check("and learns that it isn't in the call", s == 200 and not r["in_call"], r)

    # Six people fit.
    extra = []
    for i in range(5):
        name = f"eg{i}_{RUN}"
        extra.append((name, signup(name)))
    call("POST", f"/conversations/{grp['id']}/members", {"usernames": [n for n, _ in extra]}, A)
    joined = [call("POST", path, tab(f"g-{n[:3]}"), t)[0] for n, t in extra]
    check("a call holds six people", joined == [200, 200, 200, 200, 409], joined)
    s, r = call("DELETE", f"/conversations/{grp['id']}/members/{extra[0][0]}", token=A)
    s, r = call("GET", path, token=A)
    check("removing someone from the group takes them out of the call", extra[0][0] not in ids(r["call"]) and len(ids(r["call"])) == 5, r)
    s, r = call("GET", path, token=extra[0][1])
    check("and hides it from them", s == 404, r)
    for n, t in extra[1:4]:
        call("POST", f"{call_path}/leave", {"client_id": f"g-{n[:3]}"}, t)
    call("POST", f"{call_path}/leave", {"client_id": "g-a"}, A)
    s, r = call("GET", path, token=A)
    check("the call goes on without its starter", ids(r["call"]) == [bob], r)
    call("POST", f"{call_path}/leave", {"client_id": "g-b2"}, B)
    s, r = call("GET", path, token=A)
    check("and ends with the last person", r["call"] is None, r)
    s, hist = call("GET", f"{G}/messages", token=A)
    log = json.loads(next(m for m in hist["items"] if m["kind"] == "call")["body"])
    check("it's logged once, with how many came", log["group"] and log["people"] == 6 and log["status"] == "ended" and sum(m["kind"] == "call" for m in hist["items"]) == 1, log)

    # Two people press Call at the same moment.
    both = await asyncio.gather(*(asyncio.to_thread(call, "POST", path, tab(n), t) for n, t in (("g-a", A), ("g-b", B))))
    check("calling at the same moment makes one call", both[0][1]["id"] == both[1][1]["id"], both)
    g2 = both[0][1]["id"]
    for n, t in (("g-a", A), ("g-b", B)):
        call("POST", f"/group-calls/{g2}/leave", {"client_id": n}, t)

    # Tabs that go away without a word.
    if wb:
        for n, t in (("g-a", A), ("g-b", B), ("g-c", C)):
            s, g4 = call("POST", path, tab(n), t)
        wa, wb2, wc, wc2 = await live(A, "g-a"), await live(B, "g-b"), await live(C, "g-c"), await live(C, "g-c")
        for w in (wa, wb2, wc):
            await w.close()
        await asyncio.sleep(1)
        call("POST", f"/group-calls/{g4['id']}/alive", {"client_id": "g-b"}, B)
        while True:
            ev = json.loads(await asyncio.wait_for(wc2.recv(), 10))
            if ev.get("event") == "still_there":
                break
        check("a tab whose connection dropped is asked if it's still there", ev["to_client"] == "g-c", ev)
        call("POST", f"/group-calls/{g4['id']}/alive", {"client_id": "g-c"}, C)
        await asyncio.sleep(6)
        s, r = call("GET", path, token=B)
        check("a silent one is out of the call, and those who answered stay", sorted(ids(r["call"])) == sorted([bob, carol]), r)
        await wc2.close()
        for n, t in (("g-b", B), ("g-c", C)):
            call("POST", f"/group-calls/{g4['id']}/leave", {"client_id": n}, t)

    # Who doesn't get rung.
    call("PUT", f"/conversations/{grp['id']}/prefs", {"muted": True}, C)
    call("POST", f"/users/{alice}/block", token=B)
    s, g3 = call("POST", path, tab("g-a"), A)
    check("muting the group or a block means no ringing", s == 200 and bob not in ringing(g3) and carol not in ringing(g3) and extra[4][0] in ringing(g3), g3)
    call("DELETE", f"/users/{alice}/block", token=B)
    call("POST", f"/group-calls/{g3['id']}/leave", {"client_id": "g-a"}, A)
    s, hist = call("GET", f"{G}/messages", token=A)
    check("a call nobody joined says so", json.loads(hist["items"][0]["body"])["status"] == "missed", hist["items"][0])
    if wb:
        await wb.close()


async def calls_and_moderation():
    """Calls when someone is suspended, banned, blocked or deletes their account."""
    names = [f"em{i}_{RUN}" for i in range(5)]
    tokens = [signup(n) for n in names]
    ids = [call("GET", "/me", token=t)[1]["id"] for t in tokens]
    ann, ben, cat, dan, eve = tokens

    def chat(token, other):
        return call("POST", "/conversations", {"usernames": [other]}, token)[1]["id"]

    def in_a_call(a, b, conv):
        s, c = call("POST", f"/conversations/{conv}/calls", {"kind": "audio", "client_id": "m-a"}, a)
        s, r = call("POST", f"/calls/{c['id']}/accept", {"client_id": "m-b"}, b)
        assert s == 200, r
        return c["id"]

    def decide(user, action):
        s, r = call("POST", f"/admin/users/{user}/decide", {"action": action, "days": 3, "reason": "harassment"}, ADMIN)
        assert s == 200, r

    def status(call_id, token):
        return call("GET", f"/calls/{call_id}", token=token)[1]["status"]

    s, grp = call("POST", "/conversations", {"usernames": names[1:4], "title": "Moderated"}, ann)
    path = f"/conversations/{grp['id']}/group-call"
    people = lambda: [p["user"]["username"] for p in call("GET", path, token=ann)[1]["call"]["people"]]

    # A block ends the call, and keeps the rest of the chat quiet too.
    ab = chat(ann, names[1])
    s, m = call("POST", f"/conversations/{ab}/messages", {"kind": "text", "body": "hello"}, ben)
    c = in_a_call(ann, ben, ab)
    call("POST", f"/users/{names[0]}/block", token=ben)
    check("blocking someone ends the call with them", status(c, ann) == "ended")
    s, r = call("PUT", f"/messages/{m['id']}/reaction", {"emoji": "👍"}, ann)
    check("a blocked person can't react to messages", s == 403, r)
    ws = await live(ben)
    if ws:
        call("POST", f"/conversations/{ab}/typing", token=ann)
        call("POST", f"/conversations/{ab}/read", token=ann)
        call("POST", f"/conversations/{grp['id']}/typing", token=ann)
        ev = json.loads(await asyncio.wait_for(ws.recv(), 5))
        check("and the other doesn't see them typing or reading, except in groups", ev["type"] == "typing" and ev["conversation_id"] == grp["id"], ev)
        await ws.close()
    call("DELETE", f"/users/{names[0]}/block", token=ben)

    # Suspended in a one-to-one call, then in a group call.
    c = in_a_call(ann, ben, ab)
    decide(ids[1], "suspend")
    check("a suspension ends their call", status(c, ann) == "ended")
    s, r = call("POST", f"/conversations/{ab}/calls", {"kind": "audio", "client_id": "m-a"}, ann)
    check("and nobody can ring them, without saying why", s == 409 and "suspend" not in r["error"], r)
    ws = await live(cat, "m-c")
    s, g = call("POST", path, {"kind": "audio", "client_id": "m-a"}, ann)
    check("a group call doesn't ring them either", names[1] not in [u["username"] for u in g["ringing"]] and len(g["ringing"]) == 2, g)
    call("POST", path, {"kind": "audio", "client_id": "m-c"}, cat)
    call("POST", path, {"kind": "audio", "client_id": "m-d"}, dan)
    decide(ids[2], "suspend")
    check("a suspension takes them out of a group call at once", people() == [names[0], names[3]], people())
    if ws:
        while True:
            ev = json.loads(await asyncio.wait_for(ws.recv(), 5))
            if ev.get("event") == "removed":
                break
        check("and their app is told, so it hangs up", ev["call_id"] == g["id"] and ev["reason"] == "account", ev)
        await ws.close()
    s, r = call("POST", "/me/delete", {"confirm": names[3], "password": "password123"}, dan)
    check("someone who deletes their account leaves the call at once", s == 200 and people() == [names[0]], r)
    call("POST", f"/group-calls/{g['id']}/leave", {"client_id": "m-a"}, ann)

    ae = chat(ann, names[4])
    c = in_a_call(ann, eve, ae)
    decide(ids[4], "ban")
    check("a ban ends their call", status(c, ann) == "ended")
    s, r = call("POST", f"/conversations/{ae}/calls", {"kind": "audio", "client_id": "m-a"}, ann)
    check("and a banned person doesn't ring", s == 409, r)


key_backup()
device_links()
history_and_search()
asyncio.run(calls())
asyncio.run(group_calls())
asyncio.run(calls_and_moderation())
while stored(f["url"]) is not None and time.time() < unsent_at + 60:
    time.sleep(1)
check("unsending deletes the file from storage", stored(f["url"]) is None)
s, r = call("POST", f"/messages/{pic['id']}/restore", token=A)
check("and by then it's too late to undo", s == 404, r)
print(f"\nAll {passed} checks passed.")
