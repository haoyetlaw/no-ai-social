"""End-to-end check of who can see and do what, and of what's left behind when things go away.

Usage: python scripts/security_test.py [base_url] [media_base_url]
Defaults to http://localhost:8080 (the Docker stack). Needs DEV_MODE=true and ADMIN_EMAILS
including admin@test.com. Uses only the standard library; the live connection checks also use
the `websockets` package when it is installed.

Unlike the other scripts, this one runs every check and lists the failures at the end.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import random
import struct
import sys
import time
import urllib.error
import urllib.request
import uuid
import zlib
from pathlib import Path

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


def upload(token, data=None, name="x.png", ctype="image/png"):
    boundary = uuid.uuid4().hex
    data = data or png([random.randrange(256) for _ in range(3)])
    raw = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {ctype}\r\n\r\n".encode()
           + data + f"\r\n--{boundary}--\r\n".encode())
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


def story_seen_by(token):
    """The story as the chat about it shows it."""
    return next(m["story"] for m in call("GET", f"/conversations/{dm['id']}/messages", token=token)[1]["items"] if m.get("story"))


check("a reply shows the story to both", story_seen_by(A).get("url") and story_seen_by(B).get("url"), story_seen_by(B))
call("DELETE", f"/users/{alice}/follow", token=B)
call("PATCH", "/me", {"is_private": True}, A)
r = story_seen_by(B)
check("but not to someone who may no longer see it", r.get("unavailable") and "url" not in r and "thumb_url" not in r, r)
check("its author still sees which one it was", story_seen_by(A).get("url"), story_seen_by(A))
call("PATCH", "/me", {"is_private": False}, A)
follow(B, alice)

s, group = call("POST", "/conversations", {"usernames": [bob, dave], "title": "Trip"}, A)
s, r = call("DELETE", f"/conversations/{group['id']}/members/{carol}", token=A)
check("only members can be removed from a group", s == 404, r)
s, r = call("GET", f"/conversations/{group['id']}/messages", token=A)
check("and nothing is announced", not any("removed" in m["body"] for m in r["items"]), r)
s, r = call("POST", f"/conversations/{group['id']}/group-call", {"kind": "audio", "client_id": f"tab-a-{RUN}"}, A)
check("start a group call", s == 200, r)
s, taken = call("POST", f"/conversations/{group['id']}/group-call", {"kind": "audio", "client_id": f"tab-a-{RUN}"}, B)
check("nobody can join it under another member's tab and get their signals", s == 409, taken)
s, r2 = call("POST", f"/conversations/{group['id']}/group-call", {"kind": "audio", "client_id": f"tab-b-{RUN}"}, B)
s2, r3 = call("POST", f"/conversations/{group['id']}/group-call", {"kind": "audio", "client_id": f"tab-a-{RUN}"}, A)
check("joining under your own works, also twice", s == 200 and s2 == 200, (r2, r3))
for tok, tab in ((A, "a"), (B, "b")):
    call("POST", f"/group-calls/{r['id']}/leave", {"client_id": f"tab-{tab}-{RUN}"}, tok)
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


# ---------------------------------------------------------------- links to photos and videos expire
def fetch(url):
    try:
        with urllib.request.urlopen(BASE + url, timeout=30) as f:
            return f.status, f.headers
    except urllib.error.HTTPError as e:
        return e.code, e.headers


def unsigned(v, at=""):
    """Every address of an uploaded file in an answer that anyone could open forever."""
    if isinstance(v, dict):
        return [x for k, y in v.items() for x in unsigned(y, f"{at}.{k}")]
    if isinstance(v, list):
        return [x for y in v for x in unsigned(y, at)]
    ours = isinstance(v, str) and v.startswith("/media/") and not v.startswith(("/media/gifs/", "/media/stickers/"))
    return [f"{at} {v}"] if ours and "&s=" not in v and not at.endswith((".caption", ".body", ".preview")) else []


erin, E = signup("serin")
s, photo = upload(E)
link = photo["url"]
plain = link.split("?")[0]
s, h = fetch(link)
check("a signed link opens the photo", s == 200 and h["Content-Type"].startswith("image/"), [s, link])
check("only the visitor's own browser may keep it", h["Cache-Control"].startswith("private"), h["Cache-Control"])
s, h = fetch(plain)
check("the bare address doesn't", s == 403 and h["Cache-Control"] == "no-store", [s, str(h)])
expiry = int(link.split("e=")[1].split("&")[0])
check("links last between 12 and 24 hours", 12 * 3600 - 60 <= expiry - time.time() <= 24 * 3600 + 60, expiry - time.time())
check("a link can't be made to last longer", fetch(link.replace(f"e={expiry}", f"e={expiry + 86400}"))[0] == 403)
other = upload(E)[1]["url"]
check("or moved to another file", fetch(other.split("?")[0] + "?" + link.split("?")[1])[0] == 403)
for trick in (f"/media/gifs/..{plain[6:]}", f"/media/gifs/%2e%2e{plain[6:]}", f"/media/gifs/..%2f{plain[7:]}", f"//media{plain[6:]}"):
    s, h = fetch(trick)
    check(f"no way round by {trick.split(plain[7:])[0]}", s != 200 or not h["Content-Type"].startswith("image/"), [s, trick])
    s, h = fetch(trick.replace("/gifs/", "/stickers/"))
    check("nor by way of the stickers", s != 200 or not h["Content-Type"].startswith("image/"), [s, trick])
check("the sample GIFs stay open", fetch("/media/gifs/lol.gif")[0] == 200)
s, p = call("POST", "/posts", {"kind": "photo", "caption": plain, "media_ids": [photo["id"]]}, E)
check("an address typed in a caption isn't signed", s == 200 and p["caption"] == plain and "&s=" in p["media"][0]["url"], p)
s, story = call("POST", "/stories", {"media_id": upload(E)[1]["id"], "caption": "my day"}, E)
check("post a story", s == 200, story)
s, hl = call("POST", "/highlights", {"title": "Best", "story_ids": [story["id"]]}, E)
s, r = call("PATCH", f"/highlights/{hl.get('id')}", {"cover_url": link}, E)
check("a signed link can be sent back as a highlight's cover", s == 200, [hl, r])
follow(E, alice)
s, dm_e = call("POST", "/conversations", {"usernames": [alice]}, E)
s, sent = call("POST", f"/conversations/{dm_e['id']}/messages", {"kind": "image", "media_id": upload(E)[1]["id"]}, E)
s, words = call("POST", f"/conversations/{dm_e['id']}/messages", {"kind": "text", "body": "see you at 8"}, E)
s, gone = call("POST", f"/conversations/{dm_e['id']}/messages", {"kind": "text", "body": "sent by mistake"}, E)
call("DELETE", f"/messages/{gone['id']}", token=E)
call("POST", f"/posts/{p['id']}/like", token=A)
call("POST", "/reports", {"target_type": "post", "target_id": p["id"], "reason": "spam"}, D)
bare = []
for path, token in [
    ("/feed", E), (f"/posts/{p['id']}", None), (f"/users/{erin}", A), (f"/users/{erin}/posts", A), ("/explore", None), ("/stories/feed", E),
    (f"/users/{erin}/highlights", A), (f"/users/{erin}/stories", E), ("/conversations", A), (f"/conversations/{dm_e['id']}/messages", A),
    (f"/conversations/{dm_e['id']}/media", A), ("/notifications", E), ("/me", E), ("/me/export", E), (f"/me/export/chats/{dm_e['id']}", E),
    ("/admin/reports", ADMIN), ("/admin/overview", ADMIN), ("/admin/posts", ADMIN), ("/admin/users", ADMIN), (f"/admin/users/{call('GET', '/me', token=E)[1]['id']}", ADMIN),
]:
    s, r = call("GET", path, token=token)
    bare += [f"{path}{x}" for x in unsigned(r)]
check("every answer signs its files", not bare, bare)

# ---------------------------------------------------------------- the data download
s, r = call("GET", "/me/export", token=E)
check("the download has your stories", s == 200 and [(x["caption"], x["highlights"]) for x in r["stories"]] == [("my day", ["Best"])], r.get("stories"))
check("and lists your chats", [x["members"] for x in r["chats"]] == [sorted([alice, erin])], r.get("chats"))
week = int(r["stories"][0]["media"]["url"].split("e=")[1].split("&")[0]) - time.time()
check("its links last a week", 6.9 * 86400 < week < 7.1 * 86400 and fetch(r["posts"][0]["media"][0]["url"])[0] == 200, week)
s, r = call("GET", f"/me/export/chats/{dm_e['id']}", token=E)
bodies = [m["body"] for m in r["items"] if not m["deleted"]]
check("messages come chat by chat", s == 200 and "see you at 8" in bodies, r)
check("without what was unsent", "sent by mistake" not in json.dumps(r), r)
s, r = call("GET", f"/me/export/chats/{dm_e['id']}", token=C)
check("nobody else can download your chats", s in (403, 404), r)

# ---------------------------------------------------------------- AI flags
new = [signup(f"sf{i}") for i in range(3)]
work = post(E, "Wrote this on the train")
for _, tok in new:
    s, r = call("POST", f"/posts/{work['id']}/ai-flag", {"reason": "text"}, tok)
check("three brand-new accounts can't mark a post disputed", s == 200 and r["ai_flagged"] and r["ai_status"] == "none" and r["ai_flag_count"] == 0, r)
s, r = call("GET", "/admin/ai-disputes", token=ADMIN)
mine = [x for x in r if x["post"]["id"] == work["id"]]
check("moderators still see their flags", mine and mine[0]["reasons"] == {"text": 3}, r)
ids = [call("GET", "/me", token=tok)[1]["id"] for _, tok in new]
for i, tok in zip(ids, [tok for _, tok in new]):
    call("POST", f"/admin/users/{i}/vouched", token=ADMIN)
    s, r = call("POST", f"/posts/{work['id']}/ai-flag", {"reason": "text"}, tok)
check("three vouched members can", r["ai_status"] == "disputed" and r["ai_flag_count"] == 3, r)
call("PATCH", f"/admin/users/{ids[0]}", {"status": "banned"}, ADMIN)
s, r = call("GET", f"/posts/{work['id']}", token=E)
check("a banned member's flag stops counting", r["ai_status"] == "none" and r["ai_flag_count"] == 2, r)
call("POST", f"/admin/posts/{work['id']}/ai-verdict", {"verdict": "human"}, ADMIN)
s, r = call("DELETE", f"/posts/{work['id']}/ai-flag", token=new[1][1])
check("a flag a moderator overruled stays on record", s == 400, r)

# ---------------------------------------------------------------- badges that rest on a banned member
vouchers = [signup(f"sv{i}") for i in range(3)]
friend, F = signup("sfriend")
for _, tok in vouchers:
    call("POST", f"/admin/users/{call('GET', '/me', token=tok)[1]['id']}/vouched", token=ADMIN)
    call("POST", f"/users/{friend}/follow", token=tok)
    call("POST", f"/users/{friend}/vouch", {}, tok)
check("three vouches give the badge", call("GET", f"/users/{friend}", token=E)[1]["vouched"])
bad = call("GET", "/me", token=vouchers[0][1])[1]["id"]
call("PATCH", f"/admin/users/{bad}", {"status": "banned"}, ADMIN)
check("it goes when one of them is banned", not call("GET", f"/users/{friend}", token=E)[1]["vouched"])
call("PATCH", f"/admin/users/{bad}", {"status": "active"}, ADMIN)
check("and comes back with them", call("GET", f"/users/{friend}", token=E)[1]["vouched"])

# ---------------------------------------------------------------- moderators and their own things
mod, MOD = signup("smod")
mod_id = call("GET", "/me", token=MOD)[1]["id"]
call("PATCH", f"/admin/users/{mod_id}", {"role": "moderator"}, ADMIN)


def queue(path, token):
    return call("GET", f"/admin/{path}", token=token)[1]


theirs = post(MOD, f"Something a moderator wrote {RUN}")
before = queue("pulse", MOD)["attention"]
s, r = call("POST", "/reports", {"target_type": "post", "target_id": theirs["id"], "reason": "hate", "details": "From me"}, C)
rid = next(x["id"] for x in queue("reports", ADMIN) if x["target_id"] == theirs["id"])
check("a moderator doesn't see reports about themselves, or who made them", not any(x["target_id"] == theirs["id"] for x in queue("reports", MOD)))
check("nor in the number of open ones", queue("pulse", MOD)["attention"] == before, before)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "dismiss"}, MOD)
check("and can't dismiss them", s == 403, r)
s, r = call("POST", "/admin/reports/bulk", {"ids": [rid], "action": "dismiss"}, MOD)
check("not in bulk either", r["done"] == [] and len(r["failed"]) == 1, r)
for _, tok in new[1:]:
    call("POST", f"/posts/{theirs['id']}/ai-flag", {"reason": "text"}, tok)
s, r = call("POST", f"/posts/{theirs['id']}/ai-flag", {"reason": "text"}, C)
check("a moderator doesn't see that their post was flagged", any(x["post"]["id"] == theirs["id"] for x in queue("ai-disputes", ADMIN)) and not any(x["post"]["id"] == theirs["id"] for x in queue("ai-disputes", MOD)), r)
s, r = call("POST", f"/admin/posts/{theirs['id']}/ai-verdict", {"verdict": "human"}, MOD)
check("and can't clear it", s == 403, r)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "remove"}, ADMIN)
check("an admin can act on it", s == 200, r)
s, r = call("POST", f"/admin/posts/{theirs['id']}/restore", token=MOD)
check("a moderator can't put their own post back", s == 403, r)
s, d = call("GET", "/me/decisions", token=MOD)
call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "I disagree with this"}, MOD)
check("a moderator doesn't see their own appeal in the queue", any(x["id"] == d[0]["id"] for x in queue("appeals", ADMIN)) and not any(x["id"] == d[0]["id"] for x in queue("appeals", MOD)))
s, r = call("POST", f"/admin/appeals/{d[0]['id']}", {"outcome": "reversed"}, MOD)
check("and can't grant it", s == 403, r)
s, r = call("POST", f"/admin/appeals/{d[0]['id']}", {"outcome": "reversed"}, ADMIN)
check("someone else can", s == 200 and call("GET", f"/posts/{theirs['id']}", token=C)[0] == 200, r)

# What someone deleted themselves stays deleted, also after a moderator looked at it.
regret = post(E, f"Better not {RUN}")
call("POST", "/reports", {"target_type": "post", "target_id": regret["id"], "reason": "spam"}, C)
call("DELETE", f"/posts/{regret['id']}", token=E)
s, r = call("POST", f"/admin/posts/{regret['id']}/restore", token=MOD)
check("the team can't put back a post its author deleted", s == 403, r)
rid = next(x["id"] for x in queue("reports", MOD) if x["target_id"] == regret["id"])
call("POST", f"/admin/reports/{rid}/resolve", {"action": "remove"}, MOD)
s, r = call("POST", f"/admin/posts/{regret['id']}/restore", token=MOD)
s2, r2 = call("POST", f"/posts/{regret['id']}/restore", token=E)
check("not after acting on a report either, and its author can't undo it then", s == 403 and s2 == 404, (r, r2))
s, draft = call("POST", "/posts", {"kind": "text", "caption": f"Half a thought {RUN}", "draft": True}, E)
call("DELETE", f"/posts/{draft['id']}", token=E)
s, r = call("POST", f"/admin/posts/{draft['id']}/restore", token=ADMIN)
check("a deleted draft is never published by the team", s == 403 and call("GET", f"/posts/{draft['id']}")[0] == 404, r)
oops = post(E, f"Fine after all {RUN}")
call("POST", f"/admin/posts/{oops['id']}/remove", {}, MOD)
s, r = call("POST", f"/admin/posts/{oops['id']}/restore", token=MOD)
check("what the team removed, it can put back", s == 200 and call("GET", f"/posts/{oops['id']}")[0] == 200, r)


# ---------------------------------------------------------------- the web app's cookie
def web(method, path, body=None, cookie=None, header=True, origin="http://localhost:8080", token=None):
    """Like the web app: no token in sight, only a cookie and the X-Human-Web header."""
    h = {"Content-Type": "application/json", "Origin": origin}
    if header:
        h["X-Human-Web"] = "1"
    if cookie:
        h["Cookie"] = cookie
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    for attempt in range(8):
        req = urllib.request.Request(f"{BASE}/api{path}", data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=30) as f:
                return f.status, json.loads(f.read() or b"{}"), f.headers.get("Set-Cookie", "")
        except urllib.error.HTTPError as e:
            text = e.read()
            try:
                return e.code, json.loads(text or b"{}"), e.headers.get("Set-Cookie", "")
            except ValueError:
                if e.code != 429:  # as in call(): only nginx's per-address limit is worth waiting for
                    raise
                time.sleep(0.5 * (attempt + 1))
    raise RuntimeError(f"{method} {path} kept hitting the proxy rate limit")


creds = {"identifier": erin, "password": "password123"}
s, r, c = web("POST", "/auth/login", creds)
check("the web app gets no token it could leak", s == 200 and "token" not in r and r["user"]["username"] == erin, r)
check("but a cookie scripts can't read", all(x in c for x in ("HttpOnly", "SameSite=Strict", "Path=/api")) and "Secure" not in c, c)
check("https sites get a cookie for https only", "Secure" in web("POST", "/auth/login", creds, origin="https://human.example")[2])
jar = c.split(";")[0]
check("the cookie signs the web app in", web("GET", "/me", cookie=jar)[1].get("username") == erin)
check("another website can't use it", web("GET", "/me", cookie=jar, header=False)[0] == 401 and web("POST", "/posts", {"kind": "text", "caption": "x"}, cookie=jar, header=False, origin="https://evil.example")[0] == 401)
req = urllib.request.Request(f"{BASE}/api/posts", method="OPTIONS", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-human-web"})
try:
    allowed = urllib.request.urlopen(req, timeout=30).headers.get("Access-Control-Allow-Origin")
except urllib.error.HTTPError as e:
    allowed = e.headers.get("Access-Control-Allow-Origin")
check("or get permission to", allowed is None, allowed)
s, r, c = web("POST", "/auth/logout", cookie=jar)
check("logging out ends the session and removes the cookie", s == 200 and "Max-Age=0" in c and web("GET", "/me", cookie=jar)[0] == 401, c)
s, r, c = web("POST", "/auth/web-session", token=E)
check("a browser that kept a token swaps it for the cookie", s == 200 and not r and web("GET", "/me", cookie=c.split(";")[0])[0] == 200, [r, c])
check("which takes a valid token", web("POST", "/auth/web-session", token=E[:-3] + "abc")[2] == "")


def app_signin(email):
    """The Android app's Google sign-in: the browser gets a code, and the app trades it for a session."""
    verifier = uuid.uuid4().hex * 2
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    browser = web("POST", "/auth/app/google", {"challenge": challenge, "dev_email": email, "dev_name": "Phone Person"})
    return browser, web("POST", "/auth/app/finish", {"code": browser[1].get("code"), "verifier": verifier})


browser, (s, r, c) = app_signin(f"ap{RUN}@gmail.com")
check("the Android app's Google sign-in leaves the browser signed out", browser[0] == 200 and browser[2] == "", browser)
check("and gives the app the cookie", s == 200 and "token" not in r and web("GET", "/me", cookie=c.split(";")[0])[0] == 200, [r, c])


# ---------------------------------------------------------------- the second sign-in step
def code_for(secret, ahead=0):
    key = base64.b32decode(secret + "=" * (-len(secret) % 8))
    h = hmac.new(key, struct.pack(">Q", int(time.time()) // 30 + ahead), hashlib.sha1).digest()
    return f"{(struct.unpack('>I', h[h[19] & 15:][:4])[0] & 0x7FFFFFFF) % 1_000_000:06}"


boss, S = signup("sg")
boss_id = call("GET", "/me", token=S)[1]["id"]
s, r = call("POST", "/me/second-step/start", {"password": "password123"}, S)
check("the second step is for admins", s == 403, r)
call("PATCH", f"/admin/users/{boss_id}", {"role": "admin"}, ADMIN)
s, r = call("GET", "/me", token=S)
check("a new admin isn't locked out", s == 200 and r["role"] == "admin" and not r["second_step"] and login(boss)[0] == 200, r)
s, r = call("POST", "/me/second-step/start", {"password": "wrong"}, S)
check("setting it up takes the password", s == 400, r)
s, setup = call("POST", "/me/second-step/start", {"password": "password123"}, S)
check("then gives a secret for the app", s == 200 and setup["secret"] in setup["uri"], setup)
check("which changes nothing yet", login(boss)[0] == 200)
s, r = call("POST", "/me/second-step/confirm", {"code": "000000"}, S)
check("a wrong code doesn't turn it on", s == 400, r)
before = login(boss)[1]["token"]
used = code_for(setup["secret"], -1)
s, r = call("POST", "/me/second-step/confirm", {"code": used}, S)
recovery = r.get("recovery_codes", [])
check("a right code does, with ten recovery codes", s == 200 and len(set(recovery)) == 10, r)
check("other devices are signed out", call("GET", "/me", token=before)[0] == 401 and call("GET", "/me", token=S)[0] == 200)
s, r = login(boss)
ticket = r.get("second_step")
check("now a password alone isn't enough", s == 403 and ticket and "token" not in r and "user" not in r, r)
check("the ticket opens nothing by itself", call("GET", "/me", token=ticket)[0] == 401)
s, r = call("POST", "/auth/second-step", {"ticket": ticket, "code": "000000"})
check("nor with a wrong code", s == 400, r)
s, r = call("POST", "/auth/second-step", {"ticket": ticket, "code": used})
check("nor with a code that was used before", s == 400, r)
code = code_for(setup["secret"])
s, r = call("POST", "/auth/second-step", {"ticket": ticket, "code": code})
check("a fresh code signs in", s == 200 and call("GET", "/admin/security", token=r["token"])[0] == 200, r)
check("a ticket works once", call("POST", "/auth/second-step", {"ticket": ticket, "code": code_for(setup["secret"], 1)})[0] == 403)
s, r, c = web("POST", "/auth/login", {"identifier": boss, "password": "password123"})
s, r, c = web("POST", "/auth/second-step", {"ticket": r["second_step"], "code": recovery[0].lower().replace("-", " ")})
check("a recovery code works too, and the web app gets its cookie", s == 200 and "token" not in r and "HttpOnly" in c, [r, c])
t2 = login(boss)[1]["second_step"]
check("but only once", call("POST", "/auth/second-step", {"ticket": t2, "code": recovery[0]})[0] == 400)
s, r = call("POST", "/auth/password/forgot", {"email": f"{boss}@test.com"})
s, r = call("POST", "/auth/password/reset", {"token": r["dev_link"].split("token=")[1], "new_password": "password789"})
check("a password reset asks for it as well", s == 403 and r.get("second_step"), r)
s, r = call("POST", "/auth/google", {"dev_email": f"{boss}@test.com"})
check("and so does Google", s == 403 and r.get("second_step"), r)
_, (s2, r2, c2) = app_signin(f"{boss}@test.com")
check("and the Android app's Google sign-in", s2 == 403 and r2.get("second_step") and c2 == "", r2)
s, r = call("POST", "/auth/second-step", {"ticket": r["second_step"], "code": recovery[1]})
S = r["token"]
check("the admin list shows who has it", any(a["username"] == boss and a["second_step"] for a in call("GET", "/admin/security", token=S)[1]["admins"]))
s, r = call("POST", "/me/second-step/recovery", {"code": recovery[2]}, S)
fresh = r.get("recovery_codes", [])
check("new recovery codes replace the old", s == 200 and len(fresh) == 10 and call("POST", "/me/second-step/off", {"code": recovery[3]}, S)[0] == 400, r)
check("turning it off takes a code", call("POST", "/me/second-step/off", {"code": ""}, S)[0] == 400)
s, r = call("POST", "/me/second-step/off", {"code": fresh[0]}, S)
check("then a password is enough again", s == 200 and login(boss, "password789")[0] == 200, r)
call("PATCH", f"/admin/users/{boss_id}", {"role": "user"}, ADMIN)

# ---------------------------------------------------------------- posts for adults
# Opening one is covered in e2e_test.py. This is about what gives away that there is one.
def join_at(name, age):
    name = f"{name}_{RUN}"
    s, r = call("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": name,
                                           "birth_date": f"{time.gmtime().tm_year - age - 1}-12-31", "country": "MY", "guardian_ok": True})
    assert s == 200, r
    return name, r["token"]


teen, TEEN = join_at("steen", 15)
adult, ADULT = join_at("sadult", 30)
artist, ARTIST = join_at("sartist", 30)
for t in (TEEN, ADULT):
    follow(t, artist)
since = call("GET", "/feed", token=TEEN)[1]["as_of"]
# Only letters, because words with digits aren't put right when they're misspelled.
word, tag = "nudestudy" + "".join(chr(ord("a") + int(c, 16)) for c in RUN), f"atelier{RUN}"
clip = (Path(__file__).parent / "fixtures" / "clip.mp4").read_bytes()
s, video = upload(ARTIST, clip, "clip.mp4", "video/mp4")
assert s == 200, video
s, series = call("POST", "/series", {"title": f"Evenings with {word}"}, ARTIST)
assert s == 200, series
s, film = call("POST", "/posts", {"kind": "video", "title": f"{word} one", "caption": f"#{tag}", "media_ids": [video["id"]],
                                  "series_id": series["id"], "adults_only": True}, ARTIST)
assert s == 200, film


def found(path, token):
    s, r = call("GET", path, token=token)
    assert s == 200, r
    return r


r = found(f"/search/series?q={word}", ADULT)
check("adults find a series with a video for adults", [x["id"] for x in r["items"]] == [series["id"]], r)
check("and hear about the new post", found(f"/feed/new?since={since.replace('+', '%2B')}", ADULT)["count"] == 1)
check("and see it counted under its tag", found(f"/tags/{tag}/posts", ADULT)["post_count"] == 1)
stranger, STRANGER = join_at("sstranger", 30)
check("and get its author suggested for the tag", artist in [u["username"] for u in found(f"/me/suggestions?tags={tag}", STRANGER) if u["tag_matches"]])
teen2, TEEN2 = join_at("steen2", 15)
for who, tok in (("under-18s", TEEN2), ("visitors", None)):
    r = found(f"/search/series?q={word}", tok)
    check(f"{who} don't get the name of a series that only has videos for adults", not r["items"] and not r["corrected"], r)
    r = found(f"/search/series?q={word[:4]}{word[5:]}", tok)
    check(f"nor do misspelled searches of {who} lead to it", not r["items"] and not r["corrected"], r)
    s, r = call("GET", f"/posts/{film['id']}/series", token=tok)
    check(f"nor does its video, for {who}", s == 200 and r is None, r)
    hidden, nothing = found(f"/search/posts?q={word}", tok), found(f"/search/posts?q=qqzz{RUN}", tok)
    check(f"to {who}, searching for a hidden post looks like searching for nothing", hidden == nothing, [hidden, nothing])
    check(f"{who} don't see it counted under its tag", found(f"/tags/{tag}/posts", tok)["post_count"] == 0)
r = found(f"/me/suggestions?tags={tag}", TEEN2)
check("nor get its author suggested for the tag", not [u for u in r if u["username"] == artist and u["tag_matches"]], r)
check("under-18s aren't told about new posts they can't see", found(f"/feed/new?since={since.replace('+', '%2B')}", TEEN)["count"] == 0)

# ---------------------------------------------------------------- comments, blocking and hidden words
host, HOST = signup("shost")
pest, PEST = signup("spest")
fan, FAN = signup("sfan")
wall = post(HOST, "an open post")


def say(token, body, on=wall, **more):
    s, r = call("POST", f"/posts/{on['id']}/comments", {"body": body, **more}, token)
    assert s == 200, r
    return r


def thread(token, on=wall):
    """The comments and replies someone sees under a post, and how many it says there are."""
    out = []
    for c in call("GET", f"/posts/{on['id']}/comments", token=token)[1]["items"]:
        out += [c, *call("GET", f"/comments/{c['id']}/replies", token=token)[1]["items"]]
    return [c["body"] for c in out], call("GET", f"/posts/{on['id']}", token=token)[1]["comment_count"]


kind = say(FAN, "kind words")
rude = say(PEST, "rude words")
say(PEST, "rude reply", parent_id=kind["id"])
say(FAN, "leave them alone", parent_id=rude["id"])
theirs = post(PEST, "the pest's post")
say(HOST, "please stop", on=theirs)
call("POST", f"/comments/{rude['id']}/pin", token=HOST)
call("POST", f"/users/{pest}/block", token=HOST)
for who, tok in (("the one who blocked them", HOST), ("others", FAN), ("visitors", None)):
    check(f"comments of someone you blocked leave your posts, for {who}", thread(tok) == (["kind words"], 1), thread(tok))
check("your comments leave their posts too", thread(FAN, theirs) == ([], 0), thread(FAN, theirs))
check("a blocked comment can't be put back by itself", call("DELETE", f"/comments/{rude['id']}/hide", token=HOST)[0] == 404)
s, r = call("GET", f"/comments/{rude['id']}", token=FAN)
check("nor opened by its link", s == 404, r)
call("POST", f"/comments/{kind['id']}/hide", token=HOST)
call("DELETE", f"/comments/{kind['id']}/hide", token=HOST)
check("hiding and showing a comment doesn't bring a blocked reply back", thread(FAN) == (["kind words"], 1), thread(FAN))
call("POST", f"/comments/{kind['id']}/hide", token=HOST)
call("DELETE", f"/users/{pest}/block", token=HOST)
check("unblocking brings comments back, except under a hidden one", thread(None) == (["rude words", "leave them alone"], 2), thread(None))
call("DELETE", f"/comments/{kind['id']}/hide", token=HOST)
check("and the rest with that one", thread(None) == (["kind words", "rude reply", "rude words", "leave them alone"], 4), thread(None))
check("on both sides", thread(None, theirs) == (["please stop"], 1), thread(None, theirs))

# Two people who blocked each other, under someone else's post.
say(FAN, "to the reply", parent_id=kind["id"], reply_to=call("GET", f"/comments/{kind['id']}/replies")[1]["items"][0]["id"])
call("POST", f"/users/{bob}/block", token=PEST)
s, r = call("GET", f"/posts/{wall['id']}/comments", token=B)
mine = next(c for c in r["items"] if c["id"] == kind["id"])
check("replies by someone who blocked you aren't counted for you", mine["reply_count"] == 1, mine)
s, r = call("GET", f"/comments/{kind['id']}/replies", token=B)
check("nor is their name on an answer to them", [c["reply_to_name"] for c in r["items"]] == [None], r)
s, r = call("GET", f"/comments/{kind['id']}/replies", token=FAN)
check("others see who it answers", [c["reply_to_name"] for c in r["items"]] == [None, pest], r)

call("PATCH", "/me", {"hidden_words": ["badword", "shut up"]}, HOST)
for text in ("a BadWord here", "bad\u200bword", "bad\u00adword", "shut  up", "shut\nup"):
    c = say(PEST, text)
    check(f"a hidden word hides {text!r}", text not in thread(None)[0], thread(None))
under = say(PEST, "fine by itself")
call("POST", f"/comments/{under['id']}/hide", token=HOST)
say(PEST, "badword below", parent_id=under["id"])
later = say(PEST, "harmless", parent_id=under["id"])
call("PATCH", f"/comments/{later['id']}", {"body": "now badword"}, PEST)
call("DELETE", f"/comments/{under['id']}/hide", token=HOST)
seen = thread(None)
check("showing a comment doesn't show replies with a hidden word", "fine by itself" in seen[0] and not [b for b in seen[0] if "badword" in b], seen)
check("and the count agrees", seen[1] == len(seen[0]), seen)

lone = post(HOST, "only a hidden comment here")
c = say(PEST, "badword", on=lone)
s, r = call("GET", f"/users/{pest}/posts?tab=commented", token=FAN)
check("a hidden comment doesn't put the post under Commented for others", lone["id"] not in [i["post"]["id"] for i in r["items"]], r)
s, r = call("GET", f"/users/{pest}/posts?tab=commented", token=PEST)
check("its writer still finds it there", lone["id"] in [i["post"]["id"] for i in r["items"]], r)

# ---------------------------------------------------------------- stories, close friends and highlights
def story(token, **more):
    s, r = call("POST", "/stories", {"media_id": upload(token)[1]["id"], **more}, token)
    assert s == 200, r
    return r["id"]


def sees(token, name, sid, hid):
    """The ways someone can get at a story."""
    lists = [call("GET", p, token=token)[1] for p in ("/stories/feed", f"/users/{name}/stories", f"/highlights/{hid}", f"/users/{name}/highlights")]
    out = [k for k, r in zip(("tray", "profile", "highlight"), lists) if sid in json.dumps(r)]
    out += ["highlights"] if hid in json.dumps(lists[3]) else []
    out += ["view"] if token and call("POST", f"/stories/{sid}/view", token=token)[0] == 200 else []
    out += ["shared"] if token and "url" in call("POST", "/messages/shared", {"stories": [sid]}, token)[1]["stories"][0] else []
    return out


follow(FAN, host)
ids = {n: call("GET", "/me", token=t)[1]["id"] for n, t in ((fan, FAN), (host, HOST), (pest, PEST), (adult, ADULT), (teen, TEEN))}
call("PATCH", "/me/close-friends", {"add": [ids[fan]]}, HOST)
close = story(HOST, close_friends=True)
s, hl = call("POST", "/highlights", {"title": "Close", "story_ids": [close]}, HOST)
everywhere = ["tray", "profile", "highlight", "highlights", "view", "shared"]
check("a close friend sees the story", sees(FAN, host, close, hl["id"]) == everywhere, sees(FAN, host, close, hl["id"]))
call("DELETE", f"/users/{fan}/follower", token=HOST)
check("a follower you remove is no close friend any more", sees(FAN, host, close, hl["id"]) == [], sees(FAN, host, close, hl["id"]))
s, r = call("GET", "/me/close-friends", token=HOST)
check("and is off the list", r == [], r)

# An under-18 starts private.
call("PATCH", "/me/close-friends", {"add": [ids[adult], ids[fan]]}, TEEN)
day = story(TEEN)
secret_day = story(TEEN, close_friends=True)
s, thl = call("POST", "/highlights", {"title": "Mine", "story_ids": [day, secret_day]}, TEEN)
for who, tok in (("a stranger", STRANGER), ("a visitor", None), ("a close friend who doesn't follow them", ADULT)):
    for which in (day, secret_day):
        check(f"{who} sees nothing of an under-18's stories", sees(tok, teen, which, thl["id"]) == [], sees(tok, teen, which, thl["id"]))
follow(ADULT, teen)
call("POST", f"/me/follow-requests/{adult}/accept", token=TEEN)
s, r = call("GET", f"/users/{teen}/stories", token=ADULT)
check("an accepted follower does", [x["id"] for x in r] == [day, secret_day], r)
s, r = call("POST", f"/stories/{day}/reply", {"body": "hi"}, ADULT)
check("but can't write to them by answering a story", s == 403, r)
s, r = call("POST", f"/stories/{day}/reply", {"reaction": "🔥"}, ADULT)
check("nor with a reaction", s == 403, r)
call("POST", f"/users/{adult}/block", token=TEEN)
check("blocking takes the stories away", sees(ADULT, teen, day, thl["id"]) == [], sees(ADULT, teen, day, thl["id"]))
call("DELETE", f"/users/{adult}/block", token=TEEN)
s, r = call("GET", "/me/close-friends", token=TEEN)
check("and unblocking doesn't make someone a close friend again", [u["username"] for u in r] == [fan], r)

# What the team takes down.
kept = story(PEST)
call("POST", "/highlights", {"title": "Kept", "story_ids": [kept]}, PEST)
call("POST", "/reports", {"target_type": "story", "target_id": kept, "reason": "spam"}, FAN)
s, r = call("GET", "/admin/reports?type=story", token=ADMIN)
check("moderators see a reported story", [x["target_state"] for x in r if x["target_id"] == kept] == ["live"], r)
call("DELETE", f"/stories/{kept}", token=PEST)
pub = story(PEST)
s, r = call("DELETE", f"/stories/{pub}", token=ADMIN)
s2, r = call("GET", "/me/decisions", token=PEST)
told = [d for d in r if d["target_type"] == "story"]
check("someone whose story the team deletes is told, and can appeal", s == 200 and len(told) == 1 and told[0]["can_appeal"], r)
check("they can't undo it", call("POST", f"/stories/{pub}/restore", token=PEST)[0] == 404)
if told:
    call("POST", f"/me/decisions/{told[0]['id']}/appeal", {"text": "It's a photo I took myself."}, PEST)
    s, r = call("POST", f"/admin/appeals/{told[0]['id']}", {"outcome": "reversed"}, ADMIN)
    s2, r2 = call("GET", f"/users/{pest}/stories", token=FAN)
    check("winning the appeal brings it back", s == 200 and [x["id"] for x in r2] == [pub], [r, r2])

# ---------------------------------------------------------------- reports about newer features, and what the team sees
rude, RUDE = signup("srude")
ida, IDA = signup("sida")
MOD2, M2 = signup("smod2")
for name in (MOD2,):
    call("PATCH", f"/admin/users/{call('GET', '/me', token=M2)[1]['id']}", {"role": "moderator"}, ADMIN)


def report(kind, target, token=IDA, reason="harassment"):
    return call("POST", "/reports", {"target_type": kind, "target_id": target, "reason": reason}, token)


def card(target, token=M2, status="open"):
    """What a moderator sees of a reported thing."""
    s, r = call("GET", f"/admin/reports?status={status}", token=token)
    return next((x for x in r if x["target_id"] == target), None)


def settle(target, action, token=M2, status="open", **more):
    return call("POST", f"/admin/reports/{card(target, status=status)['id']}/resolve", {"action": action, **more}, token)


def appeal_last(token):
    """Appeals someone's newest decision and gives its id."""
    d = call("GET", "/me/decisions", token=token)[1][0]
    s, r = call("POST", f"/me/decisions/{d['id']}/appeal", {"text": "This was a mistake, please look."}, token)
    assert s == 200, r
    return d["id"]


def waiting(decision):
    return any(x["id"] == decision for x in call("GET", "/admin/appeals", token=ADMIN)[1])


# Changing the words after a report doesn't hide what was reported.
p = post(RUDE, f"Nobody wants you here {RUN}")
report("post", p["id"])
call("PATCH", f"/posts/{p['id']}", {"caption": f"Have a nice day {RUN}"}, RUDE)
r = card(p["id"])
check("a report shows a post as it was, also after it's rewritten", r["preview"] == f"Have a nice day {RUN}" and r["earlier"] == [f"Nobody wants you here {RUN}"], r)
s, c = call("POST", f"/posts/{p['id']}/comments", {"body": "Hello"}, RUDE)
call("PATCH", f"/comments/{c['id']}", {"body": "You are nothing"}, RUDE)
report("comment", c["id"])
call("PATCH", f"/comments/{c['id']}", {"body": "Hello"}, RUDE)
r = card(c["id"])
check("and a comment that was only rude in between", r["preview"] == "Hello" and r["earlier"] == ["You are nothing"], r)
s, c2 = call("POST", f"/posts/{p['id']}/comments", {"body": "Go away"}, RUDE)
call("PATCH", f"/comments/{c2['id']}", {"body": "Welcome"}, RUDE)
report("comment", c2["id"])
check("and what a comment said at first", card(c2["id"])["earlier"] == ["Go away"], card(c2["id"]))
rude_id = call("GET", "/me", token=RUDE)[1]["id"]
call("PATCH", "/me", {"bio": "I hate Ida"}, RUDE)
report("user", rude_id)
call("PATCH", "/me", {"bio": "I love everyone"}, RUDE)
r = card(rude_id)
check("and a profile", "I love everyone" in r["preview"] and any("I hate Ida" in w for w in r["earlier"]), r)
same = post(RUDE, f"Always the same {RUN}")
report("post", same["id"])
check("nothing is shown twice when nothing changed", card(same["id"])["earlier"] == [], card(same["id"]))
s, vote = call("POST", "/posts", {"kind": "text", "caption": f"Who? {RUN}", "poll": {"options": ["Ida is ugly", "Ida is stupid"], "hours": 24}}, RUDE)
report("post", vote["id"])
check("the answers of a poll are shown", s == 200 and "Ida is stupid" in card(vote["id"])["preview"], vote)

# Series.
s, ser = call("POST", "/series", {"title": f"Why Ida is ugly {RUN}", "description": "In ten parts"}, RUDE)
clip = (Path(__file__).parent / "fixtures" / "clip.mp4").read_bytes()
s, v = upload(RUDE, clip, "clip.mp4", "video/mp4")
s, part = call("POST", "/posts", {"kind": "video", "title": "Part one", "caption": "", "media_ids": [v["id"]], "series_id": ser["id"]}, RUDE)
check("a series with a video", s == 200, part)
s, r = report("series", ser["id"])
r = card(ser["id"])
check("a series can be reported, and a moderator sees it", s == 200 and r["target_owner"] == rude and ser["title"] in r["preview"] and r["target_state"] == "live" and r["can_open"], r)
call("PATCH", f"/series/{ser['id']}", {"title": "Cooking"}, RUDE)
check("renaming it hides nothing", any(ser["title"] in w for w in card(ser["id"])["earlier"]), card(ser["id"]))
s, r = settle(ser["id"], "remove")


def series_seen(token):
    out = [call("GET", f"/series/{ser['id']}", token=token)[0] == 200]
    out += [any(x["id"] == ser["id"] for x in call("GET", f"/users/{rude}/series", token=token)[1])]
    s, got = call("GET", f"/posts/{part['id']}/series", token=token)
    return out + [s == 200 and got is not None]


check("taking it down hides it everywhere, from its author too", s == 200 and series_seen(IDA) + series_seen(RUDE) == [False] * 6, [series_seen(IDA), series_seen(RUDE)])
check("but not its videos", call("GET", f"/posts/{part['id']}", token=IDA)[0] == 200)
check("its author can't change or delete it then", call("PATCH", f"/series/{ser['id']}", {"title": "x"}, RUDE)[0] == 404 and call("DELETE", f"/series/{ser['id']}", token=RUDE)[0] == 404)
d = appeal_last(RUDE)
r = next(x for x in call("GET", "/me/decisions", token=RUDE)[1] if x["id"] == d)
check("they're told which", r["target_type"] == "series" and r["excerpt"] == "Cooking", r)
s, r = call("POST", f"/admin/appeals/{d}", {"outcome": "reversed"}, M2)
check("winning the appeal brings the series back whole", s == 200 and series_seen(IDA) == [True] * 3, [r, series_seen(IDA)])

# Things moderators can't open, because they're private: the report itself has to show all of it.
call("PATCH", "/me", {"is_private": True}, RUDE)
s, many = call("POST", "/posts", {"kind": "carousel", "caption": f"Three {RUN}", "media_ids": [upload(RUDE)[1]["id"] for _ in range(3)]}, RUDE)
report("post", many["id"])
r = card(many["id"])
check("a report has every photo of a post on a private account", len(r["files"]) == 3 and all("?e=" in f["url"] for f in r["files"]) and not r["can_open"], r)
s, v = upload(RUDE, clip, "clip.mp4", "video/mp4")
s, st = call("POST", "/stories", {"media_id": v["id"], "alt": "Ida is a rat", "close_friends": True}, RUDE)
report("story", st["id"])
r = card(st["id"])
check("and the video and words of a close friends story", [f["type"] for f in r["files"]] == ["video"] and "Ida is a rat" in r["preview"] and r["audience"] == "close_friends", r)
s, r = settle(st["id"], "remove")
s, r = settle(st["id"], "undo", status="actioned")
check("removing a story can be undone", s == 200 and [x["id"] for x in call("GET", f"/users/{rude}/stories", token=RUDE)[1]] == [st["id"]] and card(st["id"])["target_state"] == "live", r)
call("PATCH", "/me", {"is_private": False}, RUDE)

# A comment the post's author hid is still one people can report.
wall2 = post(IDA, f"My wall {RUN}")
s, c = call("POST", f"/posts/{wall2['id']}/comments", {"body": "Ugly wall"}, RUDE)
call("POST", f"/comments/{c['id']}/hide", token=IDA)
s, r = report("comment", c["id"])
check("a hidden comment can be reported, and says it's hidden", s == 200 and card(c["id"])["audience"] == "hidden", card(c["id"]))
settle(c["id"], "remove")
settle(c["id"], "undo", status="actioned")
s, r = call("GET", f"/posts/{wall2['id']}", token=IDA)
check("undoing its removal leaves it hidden and not counted", r["comment_count"] == 0 and card(c["id"])["audience"] == "hidden" and card(c["id"])["target_state"] == "live", r)

# Undo, for when a moderator picked the wrong thing.
slip = post(RUDE, f"Swimming today {RUN}")
report("post", slip["id"])
settle(slip["id"], "adults_only")
check("a post marked for adults", call("GET", f"/posts/{slip['id']}")[0] == 404 and card(slip["id"], status="actioned")["can_undo"])
s, r = settle(slip["id"], "undo", status="actioned")
check("can be put right without an appeal, and the report is open again", s == 200 and call("GET", f"/posts/{slip['id']}")[0] == 200 and card(slip["id"]) is not None, r)
check("its author sees it was taken back", call("GET", "/me/decisions", token=RUDE)[1][0]["reversed_at"] is not None)
settle(slip["id"], "remove")
d = appeal_last(RUDE)
check("their appeal waits", waiting(d))
s, r = settle(slip["id"], "undo", status="actioned")
check("undoing the removal answers it", s == 200 and not waiting(d) and call("GET", f"/posts/{slip['id']}")[0] == 200, r)
settle(slip["id"], "remove")
d = appeal_last(RUDE)
call("POST", f"/admin/posts/{slip['id']}/restore", token=ADMIN)
check("so does putting the post back from the list of posts", not waiting(d))
settle(same["id"], "dismiss")
s, r = settle(same["id"], "undo", status="dismissed")
check("there's nothing to undo about a dismissed report", s == 409, r)
settle(vote["id"], "warn")
s, r = settle(vote["id"], "undo", status="actioned")
check("a warning isn't undone from the report", s == 409 and not card(vote["id"], status="actioned")["can_undo"], r)
call("POST", f"/admin/users/{rude_id}/decide", {"action": "suspend", "days": 1}, ADMIN)
d = appeal_last(RUDE)
call("POST", f"/admin/users/{rude_id}/decide", {"action": "lift"}, ADMIN)
check("lifting a suspension answers its appeal", not waiting(d))

# A reply that comes back after the comment it answered was deleted.
s, top = call("POST", f"/posts/{wall2['id']}/comments", {"body": "Nice"}, IDA)
s, rep = call("POST", f"/posts/{wall2['id']}/comments", {"body": "Agreed", "parent_id": top["id"]}, RUDE)
call("DELETE", f"/comments/{rep['id']}", token=ADMIN)
call("DELETE", f"/comments/{top['id']}", token=IDA)
call("POST", f"/admin/appeals/{appeal_last(RUDE)}", {"outcome": "reversed"}, ADMIN)
n = call("GET", f"/posts/{wall2['id']}", token=IDA)[1]["comment_count"]
call("POST", f"/comments/{top['id']}/restore", token=IDA)
n2 = call("GET", f"/posts/{wall2['id']}", token=IDA)[1]["comment_count"]
check("isn't counted until that one is back", (n, n2) == (0, 2), (n, n2))


# What the team can look through without a report.
def browsable(words, token=ADMIN):
    return [x["caption"] for x in call("GET", f"/admin/posts?q={words}+{RUN}", token=token)[1]]


def on_file(person_id, post_id):
    return post_id in json.dumps(call("GET", f"/admin/users/{person_id}/detail", token=ADMIN)[1]["recent_posts"])


ida_id = call("GET", "/me", token=IDA)[1]["id"]
s, draft = call("POST", "/posts", {"kind": "text", "caption": f"Unsaid {RUN}", "draft": True}, IDA)
later = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 7200))
s, plan = call("POST", "/posts", {"kind": "text", "caption": f"Unsaid tomorrow {RUN}", "publish_at": later}, IDA)
check("a draft and a scheduled post can't be reported", report("post", draft["id"], RUDE)[0] == 404 and report("post", plan["id"], RUDE)[0] == 404, plan)
for x in (draft, plan):
    call("DELETE", f"/posts/{x['id']}", token=IDA)
check("the team never sees them, not even deleted", browsable("Unsaid") == [] and not on_file(ida_id, draft["id"]) and report("post", draft["id"], RUDE)[0] == 404, browsable("Unsaid"))
gone_post = post(IDA, f"Regret {RUN}")
check("the team can look through public posts", len(browsable("Regret")) == 1 and on_file(ida_id, gone_post["id"]))
call("DELETE", f"/posts/{gone_post['id']}", token=IDA)
check("but not ones their author deleted", browsable("Regret") == [] and not on_file(ida_id, gone_post["id"]))
call("PATCH", "/me", {"is_private": True}, IDA)
own = post(IDA, f"Family {RUN}")
check("nor a private account's", browsable("Family") == [] and not on_file(ida_id, own["id"]))
report("post", own["id"], RUDE)
check("until someone reports it", len(browsable("Family")) == 1 and on_file(ida_id, own["id"]))
theirs = post(M2, f"By the mod {RUN}")
report("post", theirs["id"])
s, r = call("GET", f"/admin/posts?q=mod+{RUN}", token=M2)
s, r2 = call("GET", "/admin/posts?reported=true", token=M2)
s, r3 = call("GET", f"/admin/posts?q=mod+{RUN}", token=ADMIN)
check("a moderator isn't shown there that their own post was reported", [x["open_reports"] for x in r] == [0] and theirs["id"] not in json.dumps(r2) and [x["open_reports"] for x in r3] == [1], [r, r3])

# A report outlives an account, but not what it said.
s, r = call("POST", f"/admin/users/{rude_id}/delete", {}, ADMIN)
r = card(p["id"], token=ADMIN)
check("deleting an account clears its words from reports", s == 200 and r["earlier"] == [] and r["preview"] is None and r["target_state"] is None, r)

# ---------------------------------------------------------------- live connections
# ---------------------------------------------------------------- deleting chats, blocks and changed messages
finn, FINN = signup("sfinn")
gail, GAIL = signup("sgail")
hugo, HUGO = signup("shugo")


def write(chat, body, token=FINN, **more):
    s, r = call("POST", f"/conversations/{chat}/messages", {"kind": "text", "body": body, **more}, token)
    assert s == 200, r
    return r


def seen_at(chat, name, token):
    """When someone last read a chat, as the owner of `token` is told."""
    return next(m["last_read_at"] for m in call("GET", f"/conversations/{chat}", token=token)[1]["members"] if m["username"] == name)


def looked_up(message, token):
    return [m["id"] for m in call("POST", "/messages/quoted", {"ids": [message]}, token)[1]["items"]]


pair = call("POST", "/conversations", {"usernames": [gail]}, FINN)[1]["id"]
unread = write(pair, f"Did you get this? {RUN}")
before = seen_at(pair, gail, FINN)
call("DELETE", f"/conversations/{pair}", token=GAIL)
check("deleting a chat unread doesn't look like reading it", seen_at(pair, gail, FINN) == before)
check("and leaves nothing unread", call("GET", f"/conversations/{pair}", token=GAIL)[1]["unread_count"] == 0)
check("what was deleted with a chat can't be looked up", looked_up(unread["id"], GAIL) == [] and looked_up(unread["id"], FINN) == [unread["id"]])
write(pair, "This one, I mean", reply_to=unread["id"])
check("except what someone has answered since", looked_up(unread["id"], GAIL) == [unread["id"]])
s, r = call("POST", f"/conversations/{pair}/read", token=GAIL)
check("reading shows again after that", s == 200 and seen_at(pair, gail, FINN) == r["to"], r)
late = write(pair, "And this?")
before = seen_at(pair, gail, FINN)
call("POST", f"/users/{finn}/block", token=GAIL)
call("POST", f"/conversations/{pair}/read", token=GAIL)
check("reading a chat with someone you blocked doesn't show", seen_at(pair, gail, FINN) == before)
check("but you see it as read", call("GET", f"/conversations/{pair}", token=GAIL)[1]["unread_count"] == 0)
s, r = call("PUT", f"/messages/{late['id']}", {"body": "You can't hide"}, FINN)
check("a blocked person can't change what they sent", s == 403, r)
call("DELETE", f"/users/{finn}/block", token=GAIL)
check("nor does unblocking tell them", seen_at(pair, gail, FINN) == before)

trio = call("POST", "/conversations", {"usernames": [gail, hugo], "title": "Trio"}, FINN)[1]["id"]
threat = write(trio, f"I know where you live {RUN}")
report("message", threat["id"], GAIL)
call("PUT", f"/messages/{threat['id']}", {"body": "I know a nice place"}, FINN)
report("message", threat["id"], HUGO)
call("PUT", f"/messages/{threat['id']}", {"body": "I love that place"}, FINN)
r = card(threat["id"])
check("changing a message again after another report doesn't hide the first words", r["evidence"]["body"] == "I know a nice place" and r["earlier"] == [threat["body"]], r)
s, r = settle(threat["id"], "remove")
appealed = appeal_last(FINN)
r = next(x for x in call("GET", "/admin/appeals", token=M2)[1] if x["id"] == appealed)
check("an appeal shows what was reported", threat["body"] in r["excerpt"] and "love" not in r["excerpt"], r)
again = write(trio, f"Watch your back {RUN}")
report("message", again["id"], GAIL)
settle(again["id"], "dismiss")
call("PUT", f"/messages/{again['id']}", {"body": "Take care"}, FINN)
settle(again["id"], "reopen", status="dismissed")
r = card(again["id"])
check("a report that's opened again still has the words from then", (r["evidence"] or {}).get("body") == again["body"], r)

own = write(trio, "From Hugo", HUGO)
call("DELETE", f"/conversations/{trio}/members/{hugo}", token=HUGO)
s, r = call("PUT", f"/messages/{own['id']}", {"body": "Still here"}, HUGO)
check("someone who left can't change what they wrote", s == 404, r)
check("nor look anything up", looked_up(threat["id"], HUGO) == [] and looked_up(again["id"], HUGO) == [])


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
    ws = await connect(A)
    call("POST", f"/conversations/{dm_e['id']}/messages", {"kind": "image", "media_id": upload(E)[1]["id"]}, E)
    ev = json.loads(await asyncio.wait_for(ws.recv(), 5))
    check("live events sign their files too", ev["type"] == "message" and not unsigned(ev), ev)

    # Whoever deleted a chat doesn't get its messages back by them being changed or restored.
    ws, other = await connect(GAIL), await connect(HUGO)
    three = call("POST", "/conversations", {"usernames": [gail, hugo], "title": "Three"}, FINN)[1]["id"]
    m = write(three, "Frist")
    call("DELETE", f"/conversations/{three}", token=GAIL)
    call("PUT", f"/messages/{m['id']}", {"body": "First"}, FINN)
    call("DELETE", f"/messages/{m['id']}", token=FINN)
    call("POST", f"/messages/{m['id']}/restore", token=FINN)

    async def words(socket):
        out = []
        try:
            while True:
                ev = json.loads(await asyncio.wait_for(socket.recv(), 1.5))
                if "message" in ev and ev["conversation_id"] == three and ev["message"]["kind"] == "text":
                    out.append([ev["type"], ev["message"]["body"]])
        except asyncio.TimeoutError:
            return out

    got, others = await asyncio.gather(words(ws), words(other))
    check("a deleted chat's messages don't come back when they change", got == [["message", "Frist"]], got)
    check("others in the chat get the change", others == [["message", "Frist"], ["edit", "First"], ["restore", "First"]], others)


asyncio.run(live_checks())


# ---------------------------------------------------------------- new devices of admins
def browser_login(name, cookies, password="password123"):
    """Signs in like the web app: the answer's cookies are kept in `cookies`."""
    req = urllib.request.Request(f"{BASE}/api/auth/login", data=json.dumps({"identifier": name, "password": password}).encode(), method="POST", headers={
        "Content-Type": "application/json", "X-Human-Web": "1", "Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items()),
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
    })
    for attempt in range(8):
        try:
            r = urllib.request.urlopen(req, timeout=30)
            break
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 7:
                raise
            time.sleep(0.5 * (attempt + 1))  # nginx's per-address limit; wait for it to refill
    with r:
        for c in r.headers.get_all("Set-Cookie") or []:
            assert "HttpOnly" in c and "SameSite=Strict" in c, c
            k, _, v = c.split(";")[0].partition("=")
            cookies[k] = v
        return json.loads(r.read())


def alerts(name):
    return [e for e in call("GET", "/admin/emails", token=ADMIN)[1] if e["kind"] == "new_sign_in" and e["username"] == name]


vera = f"vera_{RUN}"
s, r = call("POST", "/auth/register", {"email": f"{vera}@test.com", "password": "password123", "username": vera, "display_name": "Vera"})
call("POST", "/auth/email/verify", {"token": r["dev_email_link"].split("token=")[1]})
vera_id = r["user"]["id"]
laptop, stranger = {}, {}
browser_login(vera, laptop)
check("people who aren't admins get no sign-in emails", alerts(vera) == [] and "human_device" not in laptop, laptop)
call("PATCH", f"/admin/users/{vera_id}", {"role": "admin"}, ADMIN)
r = browser_login(vera, laptop)
mail = alerts(vera)
check("an admin hears about a new browser", len(mail) == 1 and "Chrome on Windows" in mail[0]["body"] and "human_device" in laptop, mail)
check("the token for the cookie isn't in the answer", "device_token" not in r and "token" not in r, r)
browser_login(vera, laptop)
check("but not again from the same one", len(alerts(vera)) == 1)
browser_login(vera, stranger)
check("a browser that calls itself the same is still new", len(alerts(vera)) == 2)
s, r = call("GET", "/admin/actions", token=ADMIN)
check("other admins see it in the audit log", any(a["action"] == "new_device_sign_in" and a["target_id"] == vera_id for a in r), r[:3])
s, r = login(vera)
call("POST", "/me/password", {"current_password": "password123", "new_password": "password456"}, r["token"])
n = len(alerts(vera))
browser_login(vera, stranger, "password456")
check("after a password change every browser is new again", len(alerts(vera)) == n + 1)
call("PATCH", f"/admin/users/{vera_id}", {"role": "user"}, ADMIN)

# A link can end up with anyone, so joining with it gets nobody past what its sender has set.
def joins_with(sender_token, name):
    s, link = call("GET", "/me/invite", token=sender_token)
    seen = call("GET", f"/invites/{link['code']}")[1]
    name, token = signup(name)
    s, r = call("POST", f"/invites/{link['code']}", token=token)
    assert s == 200 and r["connected"] and seen["mutual"] == link["mutual"] == r["mutual"], (link, seen, r)
    return name, token, r


invited, INVITED = join_at("iteen", 15)
inviter, INVITER = join_at("iadult", 30)
secret = post(INVITED, f"From school {RUN}")
lurker, LURKER, r = joins_with(INVITED, "inva")
check("joining with an under-18's link only asks to follow them", r["asked"] and not r["mutual"] and not r["waiting"], r)
s, p = call("GET", f"/users/{invited}", token=LURKER)
check("and they don't follow back by themselves", p["follow_status"] == "pending" and not p["follows_you"], p)
check("their posts stay hidden", call("GET", f"/posts/{secret['id']}", token=LURKER)[0] == 404)
s, r = call("POST", "/conversations", {"usernames": [invited]}, LURKER)
check("and they can't be written to", s == 403, r)
s, r = call("GET", "/me/follow-requests", token=INVITED)
check("they get to decide", [u["username"] for u in r] == [lurker], r)
check("and hear about it once", [n["kind"] for n in notes(INVITED)].count("follow_request") == 1 and "follow" not in [n["kind"] for n in notes(INVITED)], notes(INVITED))
s, r = call("POST", f"/me/follow-requests/{lurker}/accept", token=INVITED)
check("once they accept, their posts show", s == 200 and call("GET", f"/posts/{secret['id']}", token=LURKER)[0] == 200, r)
s, r = call("POST", "/conversations", {"usernames": [invited]}, LURKER)
check("but writing still needs them to follow back", s == 403, r)
call("PATCH", "/me", {"is_private": False}, INVITED)
_, NOSY, r = joins_with(INVITED, "invb")
check("an under-18 with a public account doesn't follow back either", not r["asked"] and not r["mutual"], r)
s, r = call("POST", "/conversations", {"usernames": [invited]}, NOSY)
check("so a new follower can't write to them", s == 403, r)
*_, r = joins_with(INVITER, "invc")
check("an adult's link still works both ways", r["mutual"] and not r["asked"], r)
call("PATCH", "/me", {"is_private": True}, INVITER)
*_, r = joins_with(INVITER, "invd")
check("a private adult's link asks too, so it doesn't give away anyone's age", r["asked"] and not r["mutual"], r)
call("PATCH", "/me", {"is_private": False, "dm_policy": "following"}, INVITER)
*_, r = joins_with(INVITER, "inve")
check("so does one from an adult who limits who can write", not r["asked"] and not r["mutual"], r)

req = urllib.request.Request(f"{BASE}/api/auth/logout", method="POST", headers={"X-Human-Web": "1", "Cookie": f"human_session={stranger['human_session']}"})
for attempt in range(8):
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            check("logging out empties the browser's cache of photos and videos", r.headers["Clear-Site-Data"] == '"cache"', dict(r.headers))
        break
    except urllib.error.HTTPError as e:
        if e.code != 429 or attempt == 7:
            raise
        time.sleep(0.5 * (attempt + 1))

if failed:
    print(f"\n{len(failed)} of {passed + len(failed)} checks failed:")
    for f in failed:
        print(f"  {f}")
    sys.exit(1)
print(f"All {passed} checks passed.")
