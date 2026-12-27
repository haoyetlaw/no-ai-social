"""End-to-end check of who can see and do what, and of what's left behind when things go away.

Usage: python scripts/security_test.py [base_url] [media_base_url]
Defaults to http://localhost:8080 (the Docker stack). Needs DEV_MODE=true and ADMIN_EMAILS
including admin@test.com. Uses only the standard library; the live connection checks also use
the `websockets` package when it is installed.

Unlike the other scripts, this one runs every check and lists the failures at the end.
"""
import asyncio
import json
import random
import struct
import sys
import time
import urllib.error
import urllib.request
import uuid
import zlib

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8080").rstrip("/")
RUN = uuid.uuid4().hex[:6]
passed = 0
failed = []


def call(method, path, body=None, token=None, raw=None, ctype=None):
    headers = {}
    data = None
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if raw is not None:
        data, headers["Content-Type"] = raw, ctype
    for attempt in range(8):
        req = urllib.request.Request(f"{BASE}/api{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            text = e.read()
            try:
                return e.code, json.loads(text or b"{}")
            except ValueError:
                if e.code == 429:  # nginx's per-address limit; wait for it to refill
                    time.sleep(0.5 * (attempt + 1))
                    continue
                return e.code, {"text": text.decode(errors="replace")[:200]}
    raise RuntimeError(f"{method} {path} kept hitting the proxy rate limit")


def check(name, cond, detail=""):
    global passed
    if cond:
        passed += 1
        print(f"ok    {name}")
    else:
        failed.append(name)
        print(f"FAIL  {name} {json.dumps(detail, default=str)[:400]}")


def signup(name):
    name = f"{name}_{RUN}"
    s, r = call("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": name})
    assert s == 200, r
    return name, r["token"]


def login(name, password="password123"):
    return call("POST", "/auth/login", {"identifier": name, "password": password})


def admin_token():
    s, r = login("admin@test.com")
    if s == 200:
        return r["token"]
    s, r = call("POST", "/auth/register", {"email": "admin@test.com", "password": "password123", "username": f"admin_{RUN}", "display_name": "Admin"})
    assert s == 200, r
    s, v = call("POST", "/auth/email/verify", {"token": r["dev_email_link"].split("token=")[1]})
    assert s == 200, v
    return r["token"]


def png(color):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    row = b"\x00" + bytes(color) * 40
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 40, 30, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * 30)) + chunk(b"IEND", b""))


def upload(token):
    boundary = uuid.uuid4().hex
    color = [random.randrange(256) for _ in range(3)]
    raw = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.png\"\r\nContent-Type: image/png\r\n\r\n".encode()
           + png(color) + f"\r\n--{boundary}--\r\n".encode())
    return call("POST", "/media", token=token, raw=raw, ctype=f"multipart/form-data; boundary={boundary}")


def post(token, caption, **more):
    s, r = call("POST", "/posts", {"kind": "text", "caption": caption, **more}, token)
    assert s == 200, r
    return r


def follow(token, name):
    s, r = call("POST", f"/users/{name}/follow", token=token)
    assert s == 200, r


def notes(token):
    s, r = call("GET", "/notifications", token=token)
    assert s == 200, r
    return r["items"]


alice, A = signup("sa")
bob, B = signup("sb")
carol, C = signup("sc")
dave, D = signup("sd")
ADMIN = admin_token()
me = {n: call("GET", "/me", token=t)[1] for n, t in [(alice, A), (bob, B), (carol, C), (dave, D)]}

# ---------------------------------------------------------------- private accounts
# Carol is private. Alice follows her; Bob doesn't.
follow(A, carol)
call("PATCH", "/me", {"is_private": True}, C)
secret = post(C, f"for friends only @{bob} @{alice} #secret{RUN}")
check("a mention on a private post doesn't reach people who can't see it", not notes(B), notes(B))
check("but reaches followers", [n["kind"] for n in notes(A)] == ["mention"], notes(A))
call("DELETE", f"/me/follow-requests/{alice}/accept", token=C)
call("DELETE", f"/users/{alice}/follower", token=C)
check("an old notification goes when they stop following", not notes(A), notes(A))
s, r = call("GET", "/notifications/unread", token=A)
check("and it isn't counted", r["unread"] == 0 and r["count"] == 0, r)

s, code = call("POST", "/me/meet-code", token=C)
s, r = call("POST", "/meet", {"code": code["code"]}, D)
assert s == 200, r
s, r = call("GET", f"/users/{carol}/met")
check("logged-out visitors can't list who a private account met", s == 403, r)
s, r = call("GET", f"/users/{carol}/met", token=B)
check("nor can people who don't follow it", s == 403, r)
s, r = call("GET", f"/users/{carol}/met", token=C)
check("the owner still can", s == 200 and [u["username"] for u in r] == [dave], r)
s, r = call("GET", f"/users/{dave}/met")
check("a public account's list stays public", s == 200 and len(r) == 1, r)

s, r = call("GET", f"/search/tags?q=secret{RUN}", token=B)
check("tag search hides tags only used on private posts", r == [], r)
s, r = call("GET", f"/tags/secret{RUN}/posts")
check("a tag page doesn't count them either", r["post_count"] == 0 and not r["items"], r)
s, r = call("GET", f"/search/tags?q=secret{RUN}", token=C)
check("their author still finds them", len(r) == 1, r)

# ---------------------------------------------------------------- blocking
public = post(A, f"hello from alice {RUN}")
for t in (B, D):
    call("POST", f"/posts/{public['id']}/like", token=t)
    follow(t, alice)
s, dave_comment = call("POST", f"/posts/{public['id']}/comments", {"body": "dave was here"}, D)
call("POST", f"/users/{bob}/vouch", {}, ADMIN)
call("POST", f"/admin/users/{me[dave]['id']}/vouched", token=ADMIN)
call("POST", f"/admin/users/{me[bob]['id']}/vouched", token=ADMIN)
follow(D, bob)
s, r = call("POST", f"/users/{alice}/vouch", {"note": "a friend"}, D)
check("vouching works", s == 200, r)
call("POST", f"/users/{bob}/block", token=D)
s, r = call("GET", f"/posts/{public['id']}/likes", token=B)
check("likes hide people who blocked you", dave not in [u["username"] for u in r] and bob in [u["username"] for u in r], r)
s, r = call("GET", f"/users/{alice}/followers", token=B)
check("so do follower lists", dave not in [u["username"] for u in r] and bob in [u["username"] for u in r], r)
s, r = call("GET", f"/users/{alice}/vouches", token=B)
check("and vouches", s == 200 and r == [], r)
s, r = call("GET", f"/users/{dave}/vouches", token=B)
check("someone who blocked you has no vouches page", s == 404, r)
s, r = call("GET", f"/users/{alice}/followers", token=C)
check("other people still see them", {bob, dave} <= {u["username"] for u in r}, r)
s, r = call("POST", f"/comments/{dave_comment['id']}/like", token=B)
check("you can't like their comments", s == 404, r)
s, r = call("POST", f"/posts/{public['id']}/comments", {"body": "hey", "parent_id": dave_comment["id"]}, B)
check("or reply to them", s == 400, r)

# ---------------------------------------------------------------- messages
s, dm = call("POST", "/conversations", {"usernames": [bob]}, A)
s, msg = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "between us"}, A)
s, r = call("POST", "/reports", {"target_type": "message", "target_id": msg["id"], "reason": "spam"}, D)
check("outsiders can't report a message", s == 404, r)
s, r = call("POST", "/reports", {"target_type": "message", "target_id": msg["id"], "reason": "spam"}, B)
check("people in the chat can", s == 200, r)

s, img = upload(A)
s, story = call("POST", "/stories", {"media_id": img["id"]}, A)
call("PATCH", "/me", {"dm_policy": "none"}, A)
s, r = call("POST", f"/stories/{story['id']}/reply", {"body": "nice"}, D)
check("a story reply can't get around closed messages", s == 403, r)
s, r = call("POST", f"/stories/{story['id']}/reply", {"body": "nice"}, B)
check("someone you already talk to can still reply", s == 200, r)
call("PATCH", "/me", {"dm_policy": "everyone"}, A)

s, group = call("POST", "/conversations", {"usernames": [bob, dave], "title": "Trip"}, A)
s, r = call("DELETE", f"/conversations/{group['id']}/members/{carol}", token=A)
check("only members can be removed from a group", s == 404, r)
s, r = call("GET", f"/conversations/{group['id']}/messages", token=A)
check("and nothing is announced", not any("removed" in m["body"] for m in r["items"]), r)
s, r = call("POST", f"/posts/{public['id']}/share", {"method": "dm", "conversation_ids": [str(uuid.uuid4()) for _ in range(51)]}, A)
check("a post can't be sent to unlimited chats", s == 400, r)

call("POST", f"/conversations/{group['id']}/read", token=A)
call("POST", f"/conversations/{group['id']}/messages", {"kind": "text", "body": "one"}, B)
call("POST", f"/conversations/{group['id']}/messages", {"kind": "text", "body": "two"}, D)
call("PUT", f"/conversations/{dm['id']}/prefs", {"pinned": True, "muted": True}, A)
s, chats = call("GET", "/conversations", token=A)
check("the chat list puts pinned chats first", [c["id"] for c in chats][:2] == [dm["id"], group["id"]], [c["id"] for c in chats])
g = chats[1]
check("with the last message, unread count and members", g["last_message"]["body"] == "two" and g["unread_count"] == 2
      and [m["username"] for m in g["members"]] == [alice, bob, dave] and not g["pinned"], g)
check("and your own settings", chats[0]["pinned"] and chats[0]["muted"], chats[0])
for c in chats[:2]:
    s, one = call("GET", f"/conversations/{c['id']}", token=A)
    check(f"the list and the chat agree ({'group' if c['is_group'] else 'one to one'})", one == c, [one, c])

# ---------------------------------------------------------------- admins
eve, E = signup("se")
eve_id = call("GET", "/me", token=E)[1]["id"]
eve_post = post(E, f"eve's post {RUN}")
s, r = call("PATCH", f"/admin/users/{eve_id}", {"role": "admin"}, ADMIN)
assert s == 200, r
call("POST", "/reports", {"target_type": "post", "target_id": eve_post["id"], "reason": "spam"}, A)
s, reports = call("GET", "/admin/reports", token=ADMIN)
rid = next(x["id"] for x in reports if x["target_id"] == eve_post["id"])
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "ban"}, ADMIN)
check("an admin can't be banned through a report", s == 400, r)
check("and their post stays up", call("GET", f"/posts/{eve_post['id']}")[0] == 200)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "ban"}, E)
check("an admin can't ban themself by mistake", s == 400, r)
check("which doesn't take the post down either", call("GET", f"/posts/{eve_post['id']}")[0] == 200)
call("PATCH", f"/admin/users/{eve_id}", {"role": "user"}, ADMIN)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "ban"}, ADMIN)
check("someone who isn't an admin can be", s == 200 and login(eve)[0] == 403, r)

# ---------------------------------------------------------------- account takeover
# Someone signs up with another person's email, adds their own phone number, and waits.
victim, V = signup("sv")
phone = f"+6019{random.randrange(10**7, 10**8)}"
s, r = call("POST", "/me/phone/start", {"phone": phone}, V)
s, r = call("POST", "/me/phone/verify", {"phone": phone, "code": r["dev_code"]}, V)
assert s == 200, r
s, r = call("POST", "/auth/password/forgot", {"email": f"{victim}@test.com"})
s, r = call("POST", "/auth/password/reset", {"token": r["dev_link"].split("token=")[1], "new_password": "the-real-owner"})
check("the email's owner takes the account back", s == 200, r)
check("which drops the stranger's phone number", r["user"]["phone"] is None, r["user"])
# Now the address is proved, so a normal reset keeps the phone number.
V = r["token"]
time.sleep(0.1)
phone = f"+6018{random.randrange(10**7, 10**8)}"
s, r = call("POST", "/me/phone/start", {"phone": phone}, V)
s, r = call("POST", "/me/phone/verify", {"phone": phone, "code": r["dev_code"]}, V)
s, r = call("POST", "/auth/password/forgot", {"email": f"{victim}@test.com"})
s, r = call("POST", "/auth/password/reset", {"token": r["dev_link"].split("token=")[1], "new_password": "the-real-owner2"})
check("a normal reset keeps the owner's phone number", s == 200 and r["user"]["phone"] == phone, r)

# ---------------------------------------------------------------- odd requests
try:
    s, r = call("POST", "/auth/login", {"identifier": "x" * (3 * 1024 * 1024), "password": "x"})
except (urllib.error.URLError, ConnectionError):
    s, r = 413, "connection closed while sending"
check("huge requests are turned away", s == 413, r)
s, r = login("a" * 300)
check("a silly long name just fails to log in", s == 400, r)
s, r = call("POST", "/support/guest", {"email": "a@b.com,c@d.com", "subject": "Hello there", "category": "other", "body": "Testing two addresses at once"})
check("a guest ticket takes one real address", s in (400, 404), r)
s, x = upload(A)
s, y = upload(A)
s, r = call("POST", "/posts", {"kind": "carousel", "media_ids": [x["id"], y["id"], x["id"]]}, A)
check("the same photo picked twice counts once", s == 200 and len(r["media"]) == 2, r)

# ---------------------------------------------------------------- drafts
s, draft = call("POST", "/posts", {"kind": "text", "caption": "tea or coffee?", "draft": True, "quote_of": public["id"],
                                   "poll": {"options": ["tea", "coffee"], "hours": 24}}, B)
assert s == 200, draft
check("a draft tells nobody", not any(n["kind"] == "quote" for n in notes(A)))
time.sleep(1.5)
s, r = call("POST", f"/posts/{draft['id']}/publish", token=B)
check("publishing it tells the person quoted", any(n["kind"] == "quote" for n in notes(A)), r)
check("and starts its poll then", r["poll"]["closes_at"] > draft["poll"]["closes_at"], [r["poll"], draft["poll"]])

# ---------------------------------------------------------------- ads
s, ad = call("POST", "/admin/ads", {"advertiser": "Test", "headline": f"Ad {RUN}", "cta_url": "https://example.com", "surfaces": ["feed"], "active": False}, ADMIN)
if s == 200:
    for _ in range(3):
        call("POST", f"/ads/{ad['id']}/click", token=A)
    call("POST", f"/ads/{ad['id']}/click", token=B)
    s, r = call("GET", "/admin/ads", token=ADMIN)
    check("tapping an ad again doesn't run up its clicks", next(a["clicks"] for a in r if a["id"] == ad["id"]) == 2, r[:2])
    call("DELETE", f"/admin/ads/{ad['id']}", token=ADMIN)
else:
    check("make a test ad", False, ad)

# ---------------------------------------------------------------- deleting an account
fred, F = signup("sf")
call("POST", f"/posts/{public['id']}/like", token=F)
call("POST", f"/comments/{dave_comment['id']}/like", token=F)
s, fc = call("POST", f"/posts/{public['id']}/comments", {"body": "bye"}, F)
call("POST", f"/posts/{public['id']}/comments", {"body": "why?", "parent_id": fc["id"]}, C)
call("POST", f"/posts/{public['id']}/repost", token=F)
s, club = call("POST", "/conversations", {"usernames": [bob, alice], "title": "Club"}, F)
s, before = call("GET", f"/posts/{public['id']}")
s, r = call("POST", "/me/delete", {"confirm": fred, "password": "password123"}, F)
check("delete an account", s == 200, r)
s, after = call("GET", f"/posts/{public['id']}")
want = (before["like_count"] - 1, before["comment_count"] - 2, before["repost_count"] - 1)
check("its likes, comments and reposts stop counting", (after["like_count"], after["comment_count"], after["repost_count"]) == want, [before, after])
s, r = call("GET", f"/posts/{public['id']}/comments", token=A)
check("and its likes on comments", next(c for c in r["items"] if c["id"] == dave_comment["id"])["like_count"] == 0, r)
s, r = call("GET", f"/conversations/{club['id']}", token=A)
check("a group it ran gets a new admin", [m["role"] for m in r["members"]].count("admin") == 1, r)


# ---------------------------------------------------------------- live connections
async def live_checks():
    try:
        import websockets
    except ImportError:
        print("skip  live connection checks (pip install websockets to run them)")
        return

    async def connect(token):
        _, t = call("POST", "/ws/ticket", token=token)
        ws = await websockets.connect(BASE.replace("http", "ws", 1) + f"/api/ws?ticket={t['ticket']}")
        await asyncio.wait_for(ws.recv(), 5)
        return ws

    async def closed(ws):
        try:
            while True:
                await asyncio.wait_for(ws.recv(), 3)
        except websockets.ConnectionClosed:
            return True
        except asyncio.TimeoutError:
            return False

    phone_token, laptop_token = login(bob)[1]["token"], login(bob)[1]["token"]
    phone_ws, laptop_ws = await connect(phone_token), await connect(laptop_token)
    call("POST", "/auth/logout", token=phone_token)
    check("signing out closes that device's live connection", await closed(phone_ws))
    call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "still there?"}, A)
    try:
        ev = json.loads(await asyncio.wait_for(laptop_ws.recv(), 5))
    except (websockets.ConnectionClosed, asyncio.TimeoutError) as e:
        ev = {"type": repr(e)}
    check("and leaves the others open", ev["type"] == "message", ev)
    s, r = call("POST", "/me/password", {"current_password": "password123", "new_password": "password456"}, B)
    check("changing the password closes them", s == 200 and await closed(laptop_ws), r)
    ws = await connect(B)
    call("PATCH", f"/admin/users/{me[bob]['id']}", {"status": "banned"}, ADMIN)
    check("so does a ban", await closed(ws))


asyncio.run(live_checks())

if failed:
    print(f"\n{len(failed)} of {passed + len(failed)} checks failed:")
    for f in failed:
        print(f"  {f}")
    sys.exit(1)
print(f"All {passed} checks passed.")
