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


def call(method, path, body=None, token=None):
    headers = {}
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
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "plain is still allowed"}, A)
check("plain messages still work in an encrypted chat", s == 200 and not r["encrypted"], r)
s, reply = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "reply_to": m["id"], "sender_device": b1["id"], "envelopes": seal_for(all_devices)}, B)
check("reply to a sealed message, sealed", s == 200 and reply["reply_to"]["encrypted"] and reply["reply_to"]["body"] == "", reply)

# A removed device stops getting new messages.
s, r = call("DELETE", f"/e2ee/devices/{b2['id']}", token=B)
check("remove a device key", s == 200, r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for(all_devices)}, A)
check("sealing for a removed device is refused", s == 409, r)
s, keys = call("GET", f"/conversations/{dm['id']}/keys", token=A)
bobs = next(x for x in keys["members"] if x["user_id"] == me_b["id"])
check("the removed key moves to past devices", [d["id"] for d in bobs["devices"]] == [b1["id"]] and [d["id"] for d in bobs["past_devices"]] == [b2["id"]], bobs)
s, r = call("POST", f"/e2ee/devices/{b2['id']}/seen", token=B)
check("a removed device learns it must make a new key", s == 404, r)

# Unsending deletes the sealed copies.
s, r = call("DELETE", f"/messages/{m['id']}", token=A)
s, hist = call("GET", f"/conversations/{dm['id']}/messages", token=B)
gone = next(x for x in hist["items"] if x["id"] == m["id"])
check("unsent sealed messages lose their ciphertext", gone["deleted"] and "envelopes" not in gone, gone)

# Group chats aren't end to end encrypted.
s, grp = call("POST", "/conversations", {"usernames": [bob, carol], "title": "trio"}, A)
s, r = call("GET", f"/conversations/{grp['id']}/keys", token=A)
check("group chats report no end-to-end encryption", s == 200 and r["end_to_end"] is False and r["is_group"], r)
s, r = call("POST", f"/conversations/{grp['id']}/messages", {"kind": "text", "body": "", "sender_device": a1["id"], "envelopes": seal_for([a1["id"], b1["id"]])}, A)
check("sealing in a group is refused", s == 400, r)

# Moderators see that a reported message is encrypted, plus what the reporter shared.
s, r = call("POST", "/reports", {"target_type": "message", "target_id": reply["id"], "reason": "harassment", "details": 'Message text shared by the reporter: "go away"'}, A)
s, reps = call("GET", "/admin/reports", token=ADMIN)
rep = next((x for x in reps if x["target_id"] == reply["id"]), None)
check("reports on sealed messages say they're encrypted", rep and "End-to-end encrypted" in rep["preview"] and "shared by the reporter" in rep["details"], rep)

# ---------------------------------------------------------------- calls
s, ice = call("GET", "/calls/ice-servers", token=A)
turn = [x for x in ice["ice_servers"] if "username" in x]
check("ICE servers include STUN", s == 200 and any(str(u).startswith("stun:") for x in ice["ice_servers"] for u in x["urls"]), ice)
check("and a TURN login tied to the user", turn and turn[0]["username"].endswith(me_a["id"].replace("-", "")) and turn[0]["credential"], ice)
s, r = call("POST", f"/conversations/{grp['id']}/calls", {"kind": "video", "client_id": "tab-a"}, A)
check("group calls aren't supported yet", s == 400, r)
s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "hologram", "client_id": "tab-a"}, A)
check("only voice or video", s == 400, r)


async def live(ws_token):
    import websockets

    s, t = call("POST", "/ws/ticket", token=ws_token)
    ws = await websockets.connect(BASE.replace("http", "ws", 1) + f"/api/ws?ticket={t['ticket']}")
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

    # Blocks stop calls.
    call("POST", f"/users/{alice}/block", token=B)
    s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "tab-a"}, A)
    check("you can't call someone who blocked you", s == 403, r)
    call("DELETE", f"/users/{alice}/block", token=B)
    for w in (wa, wb):
        if w:
            await w.close()


asyncio.run(calls())
print(f"\nAll {passed} checks passed.")
