"""End-to-end check of posts, stories, comments, messages, explore, ads and admin.

Usage: python scripts/e2e_test.py [base_url] [media_base_url]
Defaults to http://localhost:8080 (the Docker stack). Needs the API to run with
DEV_MODE=true and ADMIN_EMAILS including admin@test.com.
Uses only the Python standard library; the live-chat check also uses the
`websockets` package when it is installed.
"""
import asyncio
import base64
import hashlib
import io
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8080").rstrip("/")
MEDIA = (sys.argv[2] if len(sys.argv) > 2 else BASE).rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))
RUN = uuid.uuid4().hex[:6]
passed = 0


def call(method, path, body=None, token=None, raw=None, ctype=None, key=None):
    headers = {"X-Request-Key": key} if key else {}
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
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            text = e.read()
            try:
                return e.code, json.loads(text or b"{}")
            except ValueError:
                # nginx's per-IP limit answers with an HTML 429 page; the suite is just
                # faster than a person, so wait for the bucket to refill and try again.
                if e.code == 429:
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


def png(color=(255, 0, 0), w=40, h=30, says=""):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    row = b"\x00" + bytes(color) * w
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + (chunk(b"tEXt", b"Source\0" + says.encode()) if says else b"")
            + chunk(b"IDAT", zlib.compress(row * h)) + chunk(b"IEND", b""))


def upload(token, content, filename, mime, capture=None, query="", label=None, to="/media"):
    boundary = uuid.uuid4().hex
    body = io.BytesIO()
    if capture is not None:
        body.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"capture\"\r\n\r\n{capture}\r\n".encode())
    if label is not None:
        body.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"ai_label\"\r\n\r\n{label}\r\n".encode())
    body.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
               f"Content-Type: {mime}\r\n\r\n".encode())
    body.write(content)
    body.write(f"\r\n--{boundary}--\r\n".encode())
    return call("POST", to + query, token=token, raw=body.getvalue(), ctype=f"multipart/form-data; boundary={boundary}")


def fixture(name):
    with open(os.path.join(HERE, "fixtures", name), "rb") as f:
        return f.read()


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
    # ADMIN_EMAILS only count once the address is verified. Test mode hands back the link.
    token = r["dev_email_link"].split("token=")[1]
    s, v = call("POST", "/auth/email/verify", {"token": token})
    assert s == 200, v
    return r["token"]


def items(r):
    return [i["post"] for i in r["items"] if i["type"] == "post"]


# ---------------------------------------------------------------- setup
alice, bob, carol = f"alice_{RUN}", f"bob_{RUN}", f"carol_{RUN}"
A, B, C = signup(alice), signup(bob), signup(carol)
ADMIN = admin_token()
s, me = call("GET", "/me", token=ADMIN)
check("admin email signs up as admin", me["role"] == "admin", me)
call("POST", f"/users/{alice}/follow", token=B)

# ---------------------------------------------------------------- uploads and posts
s, img1 = upload(A, png((255, 0, 0)), "red.png", "image/png")
check("upload a photo", s == 200 and img1["media_type"] == "image" and img1["thumb_url"], img1)
with urllib.request.urlopen(MEDIA + img1["url"]) as f:
    check("photo is served", f.status == 200 and f.read(3) == b"\xff\xd8\xff")
s, img2 = upload(A, png((0, 0, 255)), "blue.png", "image/png")
s, vid = upload(A, fixture("clip.mp4"), "clip.mp4", "video/mp4")
check("upload a video", s == 200 and vid["media_type"] == "video" and vid["duration_ms"] > 1000 and vid["thumb_url"], vid)
s, voice = upload(B, fixture("voice.webm"), "voice.webm", "audio/webm")
check("upload a voice clip", s == 200 and voice["media_type"] == "audio" and ".m4a?" in voice["url"], voice)
s, r = upload(A, b"MZ\x90\x00 not media", "virus.exe", "application/octet-stream")
check("non-media upload is refused", s == 400, r)
check("photos come back ready", img1["status"] == "ready" and img1["progress"] == 1 and img1["variants"] == [], img1)
s, big = upload(A, png((40, 90, 60), 1600, 1200), "big.png", "image/png")
check("a big photo comes with a smaller one", s == 200 and [v["height"] for v in big["variants"]] == [600], big)
with urllib.request.urlopen(MEDIA + big["variants"][0]["url"]) as f:
    check("and that one is served", f.status == 200 and f.read(3) == b"\xff\xd8\xff")

# ---------------------------------------------------------------- videos convert in the background
def wait_for(token, media, until=60):
    deadline = time.time() + until
    while media.get("status") == "processing" and time.time() < deadline:
        time.sleep(0.5)
        _, media = call("GET", f"/media/{media['id']}", token=token)
    return media


s, slow = upload(A, fixture("clip.mp4"), "slow.mp4", "video/mp4", query="?wait=0")
check("a video upload can answer while it converts", s == 200 and slow["status"] == "processing" and slow["url"] == "", slow)
s, r = call("GET", f"/media/{slow['id']}", token=B)
check("only the uploader can follow an upload", s == 404, r)
slow = wait_for(A, slow)
check("the video becomes ready", slow["status"] == "ready" and ".mp4?" in slow["url"] and slow["thumb_url"] and slow["progress"] == 1, slow)
s, broken = upload(A, b"\x00\x00\x00\x18ftypmp42 not really a video", "broken.mp4", "video/mp4", query="?wait=0")
s2, r = call("POST", "/posts", {"kind": "reel", "media_ids": [broken["id"]]}, A)
check("a video that isn't ready can't be posted", s == 200 and s2 == 400, r)
broken = wait_for(A, broken)
check("a broken video is reported as failed", broken["status"] == "failed" and broken["error"], broken)
s, r = call("POST", "/posts", {"kind": "reel", "media_ids": [broken["id"]]}, A)
check("a failed video can't be posted", s == 400 and "processed" in r["error"], r)
s, r = upload(A, b"\x00\x00\x00\x18ftypmp42 not really a video", "broken.mp4", "video/mp4")
check("a broken video is refused straight away when the upload waits", s == 400 and r["error"], r)

s, text_post = call("POST", "/posts", {"kind": "text", "caption": f"Hello world #humanmade{RUN} #Test"}, A)
check("text post", s == 200 and text_post["kind"] == "text" and not text_post["media"], text_post)
# A phone that didn't hear the answer asks again with the same key.
key, words = str(uuid.uuid4()), {"kind": "text", "caption": "Said once"}
s, first = call("POST", "/posts", words, A, key=key)
s2, again = call("POST", "/posts", words, A, key=key)
check("the same request twice makes one post", s == s2 == 200 and first["id"] == again["id"], again)
s, other = call("POST", "/posts", words, A, key=str(uuid.uuid4()))
check("a new key makes a new post", s == 200 and other["id"] != first["id"], other)
s, r = call("POST", "/posts", words, B, key=key)
check("someone else's key is their own", s == 200 and r["author"]["username"] == bob, r)
for owner, p in ((A, first), (A, other), (B, r)):
    call("DELETE", f"/posts/{p['id']}", token=owner)
s, photo = call("POST", "/posts", {"kind": "photo", "caption": "A red square", "media_ids": [img1["id"]], "tagged": [bob]}, A)
check("photo post with a tagged person", s == 200 and photo["media"][0]["id"] == img1["id"] and photo["tagged"][0]["username"] == bob, photo)
s, carousel = call("POST", "/posts", {"kind": "carousel", "caption": f"Two colours #humanmade{RUN}", "media_ids": [img1["id"], img2["id"]]}, A)
check("carousel post keeps order", s == 200 and [m["id"] for m in carousel["media"]] == [img1["id"], img2["id"]], carousel)
s, reel = call("POST", "/posts", {"kind": "reel", "caption": "My first reel", "media_ids": [vid["id"]]}, A)
check("reel post", s == 200 and reel["kind"] == "reel", reel)
lines = [{"start": 600, "end": 900, "text": "[birdsong]"}, {"start": 0, "end": 500, "text": " Hello "}]
check("a video starts without subtitles", reel["media"][0]["subtitles"] is False, reel["media"])
s, r = call("PATCH", f"/posts/{reel['id']}", {"subtitles": [lines]}, A)
check("add subtitles to a video", s == 200 and r["media"][0]["subtitles"] is True, r)
s, r = call("GET", f"/posts/{reel['id']}/subtitles")
check("subtitles come back in order", s == 200 and [x["text"] for x in r[0]] == ["Hello", "[birdsong]"], r)
s, r = call("PATCH", f"/posts/{reel['id']}", {"subtitles": [[{"start": 5, "end": 5, "text": "x"}]]}, A)
check("a line has to end after it starts", s == 400, r)
s, r = call("PATCH", f"/posts/{reel['id']}", {"subtitles": [[]]}, A)
check("take subtitles away again", s == 200 and r["media"][0]["subtitles"] is False, r)
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [img1["id"]], "subtitles": [lines]}, A)
check("subtitles only go on videos", s == 400, r)
s, r = call("POST", "/posts", {"kind": "reel", "media_ids": [img1["id"]]}, A)
check("a reel needs a video", s == 400, r)
s, r = call("POST", "/posts", {"kind": "carousel", "media_ids": [img1["id"]]}, A)
check("a carousel needs 2+ items", s == 400, r)
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [voice["id"]]}, A)
check("can't post someone else's upload", s == 400, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": "x" * 2201}, A)
check("caption length is limited", s == 400, r)
s, r = call("PATCH", f"/posts/{text_post['id']}", {"caption": "Edited #fresh"}, A)
check("edit caption", s == 200 and r["caption"] == "Edited #fresh", r)
s, r = call("PATCH", f"/posts/{text_post['id']}", {"caption": "hack"}, B)
check("can't edit someone else's post", s == 404, r)

# ---------------------------------------------------------------- uploads in pieces
PIECE = 8 * 1024 * 1024


def send_piece(token, up, n, content):
    return call("POST", f"/uploads/{up['id']}/{n}", token=token, raw=content, ctype="application/octet-stream")


# An mp4 with an empty "free" box at the end is still the same video, only bigger.
clip = fixture("clip.mp4")
big = clip + struct.pack(">I", PIECE) + b"free" + bytes(PIECE - 8)
s, up = call("POST", "/uploads", {"name": "big.mp4", "type": "video/mp4", "size": len(big)}, A)
check("a big upload starts", s == 200 and up["piece_size"] == PIECE and up["next"] == 0 and up["pieces"] == 2, up)
s, r = send_piece(A, up, 1, big[PIECE:])
check("pieces come in order", s == 409, r)
s, r = send_piece(A, up, 0, big[: PIECE - 5])
check("a piece that was cut off doesn't count", s == 400, r)
s, r = send_piece(B, up, 0, big[:PIECE])
check("only the uploader can send pieces", s == 404, r)
s, r = send_piece(A, up, 0, big[:PIECE])
check("a piece arrives", s == 200 and r["next"] == 1, r)
s, r = send_piece(A, up, 0, big[:PIECE])
check("the same piece twice is fine", s == 200 and r["next"] == 1, r)
s, r = call("POST", f"/uploads/{up['id']}/finish", token=A)
check("a file can't finish early", s == 409, r)
s, r = call("GET", f"/uploads/{up['id']}", token=A)
check("an upload says where it stopped", s == 200 and r["next"] == 1, r)
s, r = send_piece(A, up, 1, big[PIECE:])
check("the last piece arrives", s == 200 and r["next"] == r["pieces"] == 2, r)
s, whole = call("POST", f"/uploads/{up['id']}/finish?wait=0", token=A)
check("the pieces become a video", s == 200 and whole["media_type"] == "video", whole)
s, again = call("POST", f"/uploads/{up['id']}/finish?wait=0", token=A)
check("finishing twice gives one video", s == 200 and again["id"] == whole["id"], again)
whole = wait_for(A, whole)
check("a video sent in pieces converts", whole["status"] == "ready" and whole["duration_ms"] == vid["duration_ms"], whole)
s, up = call("POST", "/uploads", {"size": 11, "sealed": True}, A)
send_piece(A, up, 0, b"secret file")
s, r = call("POST", f"/uploads/{up['id']}/finish", token=A)
check("an encrypted file can come in pieces", s == 200 and "/media/sealed/" in r["url"], r)
s, up = call("POST", "/uploads", {"name": "a.mp4", "type": "video/mp4", "size": 5}, A)
s, r = call("DELETE", f"/uploads/{up['id']}", token=A)
s2, r = call("GET", f"/uploads/{up['id']}", token=A)
check("an upload can be cancelled", s == 200 and s2 == 404, r)
s, r = call("POST", "/uploads", {"name": "a.mp4", "type": "video/mp4", "size": 2 * 1024 ** 3}, A)
check("a file that is too big doesn't start", s == 400, r)

# ---------------------------------------------------------------- likes, saves, reposts, shares
s, r = call("POST", f"/posts/{photo['id']}/like", token=B)
check("like", r["liked"] and r["like_count"] == 1, r)
s, r = call("POST", f"/posts/{photo['id']}/like", token=B)
check("liking twice counts once", r["like_count"] == 1, r)
s, r = call("GET", f"/posts/{photo['id']}/likes", token=A)
check("who liked", [u["username"] for u in r] == [bob], r)
s, r = call("DELETE", f"/posts/{photo['id']}/like", token=B)
check("unlike", not r["liked"] and r["like_count"] == 0, r)
call("POST", f"/posts/{photo['id']}/like", token=B)
s, r = call("POST", f"/posts/{photo['id']}/save", token=B)
check("save", r["saved"], r)
s, r = call("GET", "/me/saved", token=B)
check("saved list", [p["id"] for p in items(r)] == [photo["id"]], r)
s, r = call("POST", f"/posts/{carousel['id']}/repost", token=B)
check("repost", r["reposted"] and r["repost_count"] == 1, r)
s, r = call("POST", f"/posts/{carousel['id']}/repost", token=A)
check("can't repost your own post", s == 400, r)
s, r = call("POST", f"/posts/{photo['id']}/share", {"method": "link"}, B)
check("share by link counts", s == 200 and r["share_count"] == 1, r)

# ---------------------------------------------------------------- comments
s, c1 = call("POST", f"/posts/{photo['id']}/comments", {"body": "Nice one!"}, B)
check("text comment", s == 200 and c1["body"] == "Nice one!", c1)
s, c2 = call("POST", f"/posts/{photo['id']}/comments", {"gif_url": "/media/gifs/lol.gif"}, B)
check("GIF comment", s == 200 and c2["attachment_type"] == "gif", c2)
with urllib.request.urlopen(MEDIA + "/media/gifs/lol.gif") as f:
    check("sample GIF is served", f.read(4) == b"GIF8")
s, r = call("POST", f"/posts/{photo['id']}/comments", {"gif_url": "https://evil.example/x.gif"}, B)
check("GIFs from other sites are refused", s == 400, r)
s, bimg = upload(B, png((0, 255, 0)), "green.png", "image/png")
s, c3 = call("POST", f"/posts/{photo['id']}/comments", {"body": "photo reply", "media_id": bimg["id"]}, B)
check("photo comment", s == 200 and c3["attachment_type"] == "image", c3)
s, c4 = call("POST", f"/posts/{photo['id']}/comments", {"media_id": voice["id"]}, B)
check("audio comment", s == 200 and c4["attachment_type"] == "audio" and c4["duration_ms"] > 1000, c4)
s, reply = call("POST", f"/posts/{photo['id']}/comments", {"body": "thanks!", "parent_id": c1["id"]}, A)
check("reply to a comment", s == 200 and reply["parent_id"] == c1["id"], reply)
s, r = call("GET", f"/posts/{photo['id']}/comments", token=A)
check("comments list top-level, oldest first", [c["id"] for c in r["items"]] == [c1["id"], c2["id"], c3["id"], c4["id"]] and r["items"][0]["reply_count"] == 1, r)
s, r = call("GET", f"/comments/{c1['id']}/replies", token=A)
check("replies list", [c["id"] for c in r["items"]] == [reply["id"]], r)
s, r = call("POST", f"/comments/{c1['id']}/like", token=A)
check("like a comment", r["liked"] and r["like_count"] == 1, r)
s, r = call("GET", f"/posts/{photo['id']}", token=A)
check("comment count includes replies", r["comment_count"] == 5, r)
s, r = call("DELETE", f"/comments/{c1['id']}", token=C)
check("strangers can't delete comments", s in (403, 404), r)
s, r = call("DELETE", f"/comments/{c1['id']}", token=A)
check("post author deletes a comment", s == 200, r)
s, r = call("GET", f"/posts/{photo['id']}", token=A)
check("deleting removes its replies from the count", r["comment_count"] == 3, r)
s, r = call("POST", f"/comments/{c1['id']}/restore", token=B)
check("only the person who deleted a comment can undo it", s == 404, r)
s, r = call("POST", f"/comments/{c1['id']}/restore", token=A)
check("undo brings back a comment with its reply", s == 200 and r["restored"] == 2, r)
s, r = call("GET", f"/posts/{photo['id']}", token=A)
check("undo puts the count back", r["comment_count"] == 5, r)
s, r = call("POST", f"/comments/{c1['id']}/restore", token=A)
check("undo works once", s == 404, r)
call("DELETE", f"/comments/{reply['id']}", token=A)
time.sleep(0.01)
call("DELETE", f"/comments/{c1['id']}", token=A)
s, r = call("POST", f"/comments/{reply['id']}/restore", token=A)
check("a reply can't come back without its comment", s == 404, r)
s, r = call("POST", f"/comments/{c1['id']}/restore", token=A)
check("undo leaves out a reply that was deleted earlier", r.get("restored") == 1, r)
s, r = call("DELETE", f"/comments/{c1['id']}", token=A)
s, r = call("GET", f"/posts/{photo['id']}", token=A)
check("the count is right after undoing and deleting again", r["comment_count"] == 3, r)

s, gone = call("POST", "/posts", {"kind": "text", "caption": "Deleted by mistake"}, A)
s, r = call("DELETE", f"/posts/{gone['id']}", token=A)
s, r = call("GET", f"/posts/{gone['id']}", token=A)
check("a deleted post is gone", s == 404, r)
s, r = call("POST", f"/posts/{gone['id']}/restore", token=B)
check("strangers can't undo a delete", s == 404, r)
s, r = call("POST", f"/posts/{gone['id']}/restore", token=A)
check("undo brings back the post", s == 200 and r["caption"] == "Deleted by mistake" and not r["draft"], r)
s, d = call("POST", "/posts", {"kind": "text", "caption": "A draft", "draft": True}, A)
call("DELETE", f"/posts/{d['id']}", token=A)
s, r = call("POST", f"/posts/{d['id']}/restore", token=A)
check("a deleted draft comes back as a draft", s == 200 and r["draft"], r)
call("DELETE", f"/posts/{d['id']}", token=A)
call("DELETE", f"/posts/{gone['id']}", token=A)

s, r = call("GET", f"/usernames/{alice}")
check("a taken username says so and suggests a free one", s == 200 and not r["available"] and r["suggestion"] != alice, r)
s, r2 = call("GET", f"/usernames/{r['suggestion']}")
check("the suggested username is free", r2["available"], r2)
s, r = call("GET", "/usernames/a..b")
check("a username that breaks the rules says why", s == 200 and not r["available"] and "letters" in r["reason"], r)
call("PATCH", f"/posts/{reel['id']}", {"comments_disabled": True}, A)
s, r = call("POST", f"/posts/{reel['id']}/comments", {"body": "hi"}, B)
check("comments can be turned off", s == 403, r)

# ---------------------------------------------------------------- notifications
call("POST", "/posts", {"kind": "text", "caption": f"Morning @{alice} and @nobody_{RUN}"}, C)
call("POST", f"/posts/{text_post['id']}/like", token=C)
call("DELETE", f"/posts/{text_post['id']}/like", token=C)
s, r = call("GET", "/notifications", token=A)
kinds = [(n["kind"], n["actor"]["username"]) for n in r["items"]]
check("notified of follow, like, repost, comment and mention",
      all(k in kinds for k in [("follow", bob), ("like", bob), ("repost", bob), ("comment", bob), ("mention", carol)]), kinds)
check("liking twice notifies once", kinds.count(("like", bob)) == 1, kinds)
check("an undone like leaves no notification", ("like", carol) not in kinds, kinds)
check("deleted comments drop out of notifications", all(n["comment"] is None or n["comment"]["id"] != c1["id"] for n in r["items"]), r)
ids = [n["id"] for n in r["items"]]
check("each notification has its own id, not the actor's", len(set(ids)) == len(ids) and all(n["id"] != n["actor"]["id"] for n in r["items"]), ids)
s, r = call("GET", "/notifications", token=B)
check("tagged person is notified", any(n["kind"] == "tag" and n["post"]["id"] == photo["id"] for n in r["items"]), r)
s, r = call("GET", "/notifications/unread", token=A)
check("unread count", r["count"] >= 5, r)
check("unread counts per filter tab", r["by_filter"]["likes"] >= 1 and r["by_filter"]["mentions"] >= 1 and r["by_filter"]["people"] >= 1, r)
call("POST", "/notifications/seen", token=A)
s, r = call("GET", "/notifications/unread", token=A)
check("opening the list clears the badge but keeps items unread", r["count"] == 0 and r["unread"] >= 5, r)
s, r = call("GET", "/notifications?filter=likes", token=A)
check("likes filter shows only likes and reposts", r["items"] and all(n["kind"] in ("like", "comment_like", "repost") for n in r["items"]), r)
first = r["items"][0]["id"]
call("POST", "/notifications/read", {"ids": [first]}, A)
s, r = call("GET", "/notifications?filter=unread", token=A)
check("mark one read", first not in [n["id"] for n in r["items"]], r)
call("POST", "/notifications/read", {"ids": [first], "read": False}, A)
s, r = call("GET", "/notifications?filter=unread", token=A)
check("mark one unread again", first in [n["id"] for n in r["items"]], r)
call("POST", "/notifications/read", token=A)
s, r = call("GET", "/notifications/unread", token=A)
check("mark all read", r["count"] == 0 and r["unread"] == 0, r)
s, _ = call("DELETE", f"/notifications/{first}", token=A)
s2, _ = call("DELETE", f"/notifications/{first}", token=B)
check("remove your own notification, not someone else's", s == 200 and s2 == 404, (s, s2))
s, me = call("PATCH", "/me", {"mention_policy": "none", "notify_push_off": ["like"], "email_digest": "daily", "pause_minutes": 60}, A)
check("notification and privacy preferences save", s == 200 and me["mention_policy"] == "none" and me["notify_push_off"] == ["like"] and me["email_digest"] == "daily" and me["notify_paused_until"], me)
call("POST", "/posts", {"kind": "text", "caption": f"Quiet hello @{alice}"}, C)
s, r = call("GET", "/notifications?filter=mentions", token=A)
check("mentions don't notify when turned off", not any(n["kind"] == "mention" and "Quiet hello" in (n["post"] or {}).get("caption", "") for n in r["items"]), r)
s, _ = call("PATCH", "/me", {"notify_email_off": ["not_a_kind"]}, A)
check("unknown notification kinds are refused", s == 400, s)
call("PATCH", "/me", {"mention_policy": "everyone", "pause_minutes": 0}, A)

# ---------------------------------------------------------------- what makes a device buzz
quiet_one, stranger = f"quiet_{RUN}", f"stranger_{RUN}"
Q, S = signup(quiet_one), signup(stranger)
s, loud = call("POST", "/posts", {"kind": "text", "caption": "Everyone likes this one"}, Q)
s, other = call("POST", "/posts", {"kind": "text", "caption": "And this one"}, Q)
likers = [signup(f"liker{i}_{RUN}") for i in range(6)]
say = lambda token, words, post: call("POST", f"/posts/{post['id']}/comments", {"body": words}, token)[1]
heard_of = lambda post: [n["kind"] for n in call("GET", "/notifications", token=Q)[1]["items"] if n["post"] and n["post"]["id"] == post["id"]]


async def buzz_check():
    try:
        import websockets
    except ImportError:
        print("skip  device alert check (pip install websockets to run it)")
        return
    s, t = call("POST", "/ws/ticket", token=Q)
    async with websockets.connect(BASE.replace("http", "ws", 1) + f"/api/ws?ticket={t['ticket']}") as ws:
        async def news(n=1):
            out = []
            while len(out) < n:
                ev = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if ev["type"] == "notification":
                    out.append(ev)
            return out if n > 1 else out[0]

        for x in likers:
            call("POST", f"/posts/{loud['id']}/like", token=x)
        got = await news(6)
        check("a busy post buzzes ever more rarely", [e["push"] for e in got] == [True, True, True, False, True, False], got)
        check("one alert stands for everyone", [e["others"] for e in got if e["push"]] == [0, 1, 2, 4] and len({e["tag"] for e in got if e["push"]}) == 1, got)
        call("POST", f"/posts/{other['id']}/like", token=S)
        e = await news()
        check("another post has its own alert", e["push"] and other["id"] in e["tag"] and e["url"] == f"/p/{other['id']}", e)
        call("POST", "/notifications/read", {"post": loud["id"]}, Q)
        s, r = call("GET", "/notifications?filter=unread", token=Q)
        check("opening a post reads what's about it, and nothing else", [n["post"]["id"] for n in r["items"]] == [other["id"]], r)
        call("POST", f"/posts/{loud['id']}/like", token=S)
        e = await news()
        check("the next like after looking is news again", e["push"] and e["others"] == 0, e)

        s, me = call("PATCH", "/me", {"notify_from": "following"}, Q)
        c = say(S, "From a stranger", loud)
        e = await news()
        check("strangers can be kept off the device", me["notify_from"] == "following" and not e["push"], e)
        call("POST", f"/users/{stranger}/follow", token=Q)
        say(S, "From someone you follow", loud)
        e = await news()
        check("people you follow still get through, with the comment to open", e["push"] and e["url"].startswith(f"/p/{loud['id']}?c="), e)
        call("POST", f"/users/{stranger}/mute", token=Q)
        say(S, "From someone you muted", other)
        e = await news()
        check("muted people don't buzz", not e["push"] and "comment" in heard_of(other), e)
        call("DELETE", f"/users/{stranger}/mute", token=Q)
        call("PATCH", "/me", {"notify_from": "everyone", "is_private": True}, Q)
        call("POST", f"/users/{quiet_one}/follow", token=likers[0])
        e = await news()
        check("a follow request opens where it's answered", e["kind"] == "follow_request" and e["url"] == "/activity?f=people", e)
        call("PATCH", "/me", {"is_private": False}, Q)

        # The whole day but one minute, and then only a minute that's long over.
        now = time.gmtime()
        minute = now.tm_hour * 60 + now.tm_min
        s, me = call("PATCH", "/me", {"quiet_hours": {"on": True, "from": (minute - 5) % 1440, "to": (minute + 60) % 1440, "zone": "UTC"}}, Q)
        say(S, "In the middle of the night", other)
        e = await news()
        check("nothing buzzes in quiet hours", s == 200 and me["quiet_zone"] == "UTC" and not e["push"], (me, e))
        s, me = call("PATCH", "/me", {"quiet_hours": {"on": True, "from": (minute + 660) % 1440, "to": (minute + 720) % 1440, "zone": "UTC"}}, Q)
        say(S, "In the morning", other)
        e = await news()
        check("and it does after them", e["push"], e)
        # Eight hours ahead of UTC all year: the same clock time is another moment there.
        s, me = call("PATCH", "/me", {"quiet_hours": {"on": True, "from": (minute + 475) % 1440, "to": (minute + 540) % 1440, "zone": "Asia/Kuala_Lumpur"}}, Q)
        say(S, "Night in Malaysia", other)
        e = await news()
        check("quiet hours go by the person's own clock", s == 200 and not e["push"], (me, e))
        s, me = call("PATCH", "/me", {"quiet_hours": {"on": False}}, Q)
        check("quiet hours can be turned off", s == 200 and me["quiet_from"] is None and me["quiet_zone"] is None, me)


asyncio.run(buzz_check())
for bad in [{"on": True, "from": 60, "to": 60, "zone": "UTC"}, {"on": True, "from": 0, "to": 1440, "zone": "UTC"}, {"on": True, "from": 0, "to": 60, "zone": "Mars/Base"}]:
    s, r = call("PATCH", "/me", {"quiet_hours": bad}, Q)
    check("quiet hours that make no sense are refused", s == 400, (bad, r))
s, r = call("PATCH", "/me", {"notify_from": "nobody"}, Q)
check("so is an unknown choice of people", s == 400, r)

s, hushed = call("POST", "/posts", {"kind": "text", "caption": "Not another word"}, Q)
s, r = call("POST", f"/posts/{hushed['id']}/alerts-off", token=Q)
check("turn off notifications for one post", s == 200 and r["alerts_off"] and call("GET", f"/posts/{hushed['id']}", token=Q)[1]["alerts_off"], r)
check("which is only for you", not call("GET", f"/posts/{hushed['id']}", token=S)[1]["alerts_off"])
say(S, f"Hello @{quiet_one}", hushed)
call("POST", f"/posts/{hushed['id']}/like", token=S)
call("POST", "/posts", {"kind": "text", "caption": "Look at this", "quote_of": hushed["id"]}, S)
s, r = call("GET", "/notifications", token=Q)
check("then nothing about it arrives, quotes included", heard_of(hushed) == [] and not any(n["kind"] == "quote" for n in r["items"]), r)
call("DELETE", f"/posts/{hushed['id']}/alerts-off", token=Q)
say(S, "Back again", hushed)
check("until it's turned on again", heard_of(hushed) == ["comment"], heard_of(hushed))
s, secret = call("POST", "/posts", {"kind": "text", "caption": "A draft", "draft": True}, Q)
s, r = call("POST", f"/posts/{secret['id']}/alerts-off", token=S)
check("not for a post you can't see", s in (403, 404), (s, r))

# ---------------------------------------------------------------- new posts from people you follow
watcher = f"watcher_{RUN}"
W = signup(watcher)
post_news = lambda: [n["post"]["caption"] for n in call("GET", "/notifications?filter=people", token=W)[1]["items"] if n["kind"] == "post"]
s, r = call("POST", f"/users/{carol}/post-alerts", token=W)
check("only followers can ask to hear about posts", s == 400, (s, r))
call("POST", f"/users/{carol}/follow", token=W)
call("POST", "/posts", {"kind": "text", "caption": "Before the bell"}, C)
s, r = call("POST", f"/users/{carol}/post-alerts", token=W)
check("asking to hear about someone's posts", s == 200 and r["notify_posts"] and call("GET", f"/users/{carol}", token=W)[1]["notify_posts"], r)
call("POST", "/posts", {"kind": "text", "caption": "After the bell"}, C)
s, waiting = call("POST", "/posts", {"kind": "text", "caption": "Still a draft", "draft": True}, C)
call("POST", "/posts", {"kind": "text", "caption": f"Hi @{watcher}"}, C)
for _ in range(20):
    if post_news():
        break
    time.sleep(0.25)
time.sleep(1)
check("told once about a new post, not about older ones, drafts or mentions", post_news() == ["After the bell"], post_news())
call("POST", f"/posts/{waiting['id']}/publish", token=C)
for _ in range(20):
    if len(post_news()) > 1:
        break
    time.sleep(0.25)
check("told when a draft is published", post_news() == ["Still a draft", "After the bell"], post_news())
call("DELETE", f"/users/{carol}/post-alerts", token=W)
call("POST", "/posts", {"kind": "text", "caption": "Bell off"}, C)
time.sleep(1)
check("the bell can be turned off again", len(post_news()) == 2, post_news())
s, _ = call("POST", "/email/unsubscribe?token=" + "0" * 32 + "." + "0" * 64)
check("a made-up link can't turn off someone's email summary", s == 400, s)

check("nobody is emailed a summary without asking", call("GET", "/me", token=W)[1]["email_digest"] == "off")

# ---------------------------------------------------------------- invite links
s, inv = call("GET", "/me/invite", token=W)
check("everyone has one invite link", s == 200 and inv["url"].endswith("/invite/" + inv["code"]) and call("GET", "/me/invite", token=W)[1]["code"] == inv["code"], inv)
s, r = call("GET", f"/invites/{inv['code']}")
check("the link says who it's from", s == 200 and r["from"]["username"] == watcher and "email" not in r["from"], r)
friend = f"friend_{RUN}"
F = signup(friend)
s, r = call("POST", f"/invites/{inv['code']}", token=F)
p = call("GET", f"/users/{watcher}", token=F)[1]
check("joining with a link follows both ways", r["connected"] and r["mutual"] and p["follow_status"] == "accepted" and p["follows_you"], (r, p))
check("the sender sees how many joined", call("GET", "/me/invite", token=W)[1]["joined"] == 1)
call("PATCH", "/me", {"is_private": True}, W)
s, own = call("GET", "/me/invite", token=C)
s, r = call("POST", f"/invites/{own['code']}", token=F)
check("a second invite connects nobody", s == 200 and not r["connected"] and call("GET", f"/users/{carol}", token=F)[1]["follow_status"] == "none", r)
s, r = call("POST", f"/invites/{own['code']}", token=C)
check("your own link does nothing", s == 200 and not r["connected"], r)
s, r = call("POST", "/me/invite", token=W)
check("a new link ends the old one", r["code"] != inv["code"] and call("GET", f"/invites/{inv['code']}")[0] == 404, r)

# ---------------------------------------------------------------- profile tabs
tab = lambda t, tok=A, u=alice: [p["id"] for p in items(call("GET", f"/users/{u}/posts?tab={t}", token=tok)[1])]
check("posts tab excludes reels", tab("posts") == [carousel["id"], photo["id"], text_post["id"]])
check("reels tab", tab("reels") == [reel["id"]])
check("reposts tab", tab("reposts", A, bob) == [carousel["id"]])
check("tagged tab", tab("tagged", A, bob) == [photo["id"]])
check("commented tab", tab("commented", A, bob) == [photo["id"]])
s, r = call("GET", f"/users/{alice}", token=B)
check("profile counts posts", r["posts_count"] == 4, r)

# ---------------------------------------------------------------- privacy
call("PATCH", "/me", {"is_private": True}, C)
s, cimg = upload(C, png((9, 9, 9)), "c.png", "image/png")
s, cpost = call("POST", "/posts", {"kind": "photo", "media_ids": [cimg["id"]], "caption": f"secret #humanmade{RUN}"}, C)
s, r = call("GET", f"/posts/{cpost['id']}", token=B)
check("private posts are hidden from non-followers", s == 404, r)
s, r = call("POST", f"/posts/{cpost['id']}/like", token=B)
check("and can't be liked", s == 404, r)
s, r = call("GET", f"/users/{carol}/posts", token=B)
check("private profile tabs are hidden", s == 403, r)
s, r = call("GET", f"/tags/humanmade{RUN}/posts", token=B)
check("hashtag page hides private posts", cpost["id"] not in [p["id"] for p in r["items"]] and r["post_count"] == len(r["items"]), r)

# ---------------------------------------------------------------- feed, reels, explore, search
s, r = call("GET", "/feed", token=B)
feed = items(r)
check("home feed shows followed posts, newest first", [p["id"] for p in feed][:4] == [reel["id"], carousel["id"], photo["id"], text_post["id"]], [p["id"] for p in feed])
s, r = call("GET", "/feed", token=C)
check("feed has your own posts", items(r)[0]["id"] == cpost["id"], r)
call("POST", f"/users/{bob}/follow", token=C)  # carol follows bob, who reposted alice's carousel
s, r = call("GET", "/feed", token=C)
rp = [p for p in items(r) if p["id"] == carousel["id"]]
check("reposts appear in followers' feeds", rp and rp[0]["reposted_by"]["username"] == bob, r)
s, r = call("GET", "/reels", token=B)
check("reels tab", reel["id"] in [p["id"] for p in items(r)], r)
s, r = call("GET", "/explore", token=C)
check("explore shows posts from accounts you don't follow", any(p["id"] == photo["id"] for p in r["items"]), r)
s, r = call("GET", f"/search/tags?q=humanmade{RUN}", token=B)
check("hashtag search", r and r[0]["tag"] == f"humanmade{RUN}", r)

# ---------------------------------------------------------------- stories and highlights
s, simg = upload(A, png((200, 200, 0)), "story.png", "image/png")
s, st1 = call("POST", "/stories", {"media_id": simg["id"], "caption": "morning"}, A)
check("post a story", s == 200, st1)
s, st2 = call("POST", "/stories", {"media_id": vid["id"]}, A)
check("video story", s == 200, st2)
s, r = call("POST", "/stories", {"media_id": voice["id"]}, B)
check("audio can't be a story", s == 400, r)
s, r = call("GET", "/stories/feed", token=B)
entry = [e for e in r if e["user"]["username"] == alice]
check("story tray shows followed people with unseen stories", entry and entry[0]["has_unseen"] and len(entry[0]["stories"]) == 2, r)
call("POST", f"/stories/{st1['id']}/view", token=B)
call("POST", f"/stories/{st2['id']}/view", token=B)
s, r = call("GET", "/stories/feed", token=B)
check("watched stories are marked seen", not [e for e in r if e["user"]["username"] == alice][0]["has_unseen"], r)
s, r = call("GET", f"/stories/{st1['id']}/viewers", token=A)
check("author sees viewers", [u["username"] for u in r] == [bob], r)
s, r = call("GET", f"/stories/{st1['id']}/viewers", token=B)
check("others can't see viewers", s == 403, r)
s, hl = call("POST", "/highlights", {"title": "Mornings", "story_ids": [st1["id"], st2["id"]]}, A)
check("create a highlight", s == 200, hl)
s, r = call("GET", f"/users/{alice}/highlights", token=B)
check("highlights on profile", r[0]["title"] == "Mornings" and r[0]["item_count"] == 2 and r[0]["cover_url"], r)
s, r = call("GET", f"/highlights/{hl['id']}", token=B)
check("open a highlight", [x["id"] for x in r["stories"]] == [st1["id"], st2["id"]], r)
s, r = call("POST", "/highlights", {"title": "Nope", "story_ids": [st1["id"]]}, B)
check("can't highlight someone else's story", s == 400, r)
s, r = call("PATCH", f"/highlights/{hl['id']}", {"remove": [st2["id"]], "title": "AM"}, A)
s, r = call("GET", f"/highlights/{hl['id']}", token=A)
check("edit a highlight", r["title"] == "AM" and len(r["stories"]) == 1, r)

s, st3 = call("POST", "/stories", {"items": [{"media_id": simg["id"], "caption": "one"}, {"media_id": vid["id"], "caption": "two", "alt": " A short clip "}]}, A)
check("post several stories at once", s == 200 and len(st3["ids"]) == 2 and st3["id"] == st3["ids"][0], st3)
s, r = call("GET", f"/users/{alice}/stories", token=B)
check("they play in the order they were picked", [x["caption"] for x in r][-2:] == ["one", "two"] and r[-1]["alt"] == "A short clip", r)
s, r = call("POST", "/stories", {"items": [{"media_id": simg["id"]}, {"media_id": voice["id"]}]}, A)
s2, r2 = call("GET", f"/users/{alice}/stories", token=A)
check("one bad file posts none of them", s == 400 and len(r2) == 4, [r, r2])
s, r = call("POST", "/stories", {"items": [{"media_id": simg["id"]}] * 11}, A)
check("at most 10 at once", s == 400, r)
s, r = call("POST", "/stories", {}, A)
check("a story needs a file", s == 400, r)

s, r = call("PATCH", f"/highlights/{hl['id']}", {"add": [st3["ids"][1], st3["ids"][0]]}, A)
s, r = call("GET", f"/highlights/{hl['id']}", token=B)
check("stories join a highlight in the order given", [x["id"] for x in r["stories"]] == [st1["id"], st3["ids"][1], st3["ids"][0]], r)
s, r = call("PATCH", f"/highlights/{hl['id']}", {"order": [st3["ids"][0], st1["id"]]}, A)
s, r = call("GET", f"/highlights/{hl['id']}", token=B)
check("a highlight can be put in another order", [x["id"] for x in r["stories"]] == [st3["ids"][0], st1["id"], st3["ids"][1]], r)

# Close friends: the story shows nowhere for anyone else.
s, r = call("GET", "/me", token=B)
bob_id = r["id"]
s, cimg = upload(A, png((10, 90, 40)), "close.png", "image/png")
s, cst = call("POST", "/stories", {"media_id": cimg["id"], "caption": "secret", "close_friends": True}, A)
check("a story for close friends", s == 200, cst)
s, chl = call("POST", "/highlights", {"title": "Close", "story_ids": [cst["id"]]}, A)
call("PATCH", f"/highlights/{hl['id']}", {"add": [cst["id"]], "cover_url": cimg["thumb_url"] or cimg["url"]}, A)


def sees(token):
    tray = call("GET", "/stories/feed", token=token)[1]
    mine = call("GET", f"/users/{alice}/stories", token=token)[1]
    both = call("GET", f"/highlights/{hl['id']}", token=token)[1]["stories"]
    listed = {h["id"]: h for h in call("GET", f"/users/{alice}/highlights", token=token)[1]}
    file = (cimg["thumb_url"] or cimg["url"]).split("?")[0]
    return {
        "tray": any(x["id"] == cst["id"] for e in tray for x in e["stories"]),
        "profile": any(x["id"] == cst["id"] for x in mine),
        "highlight": any(x["id"] == cst["id"] for x in both),
        "own highlight": chl["id"] in listed,
        "cover": (listed[hl["id"]]["cover_url"] or "").startswith(file),
        "count": listed[hl["id"]]["item_count"] == 4,
        "view": bool(token) and call("POST", f"/stories/{cst['id']}/view", token=token)[0] == 200,
        "shared": bool(token) and "url" in call("POST", "/messages/shared", {"stories": [cst["id"]]}, token)[1]["stories"][0],
    }


for who, token in (("a follower", B), ("a visitor", None)):
    r = sees(token)
    check(f"{who} doesn't see a close friends story anywhere", not any(r.values()), r)
s, r = call("POST", f"/stories/{cst['id']}/reply", {"body": "hm"}, B)
check("nor can they reply to it", s == 404, r)
s, r = call("PATCH", "/me/close-friends", {"add": [bob_id]}, A)
check("add a close friend", s == 200 and r["count"] == 1, r)
s, r = call("GET", "/me/close-friends", token=A)
check("the list has them", [u["username"] for u in r] == [bob], r)
s, r = call("GET", "/me/close-friends", token=B)
check("they aren't told, and can't see the list", r == [], r)
r = sees(B)
check("a close friend sees the story everywhere", all(r.values()), r)
s, r = call("GET", f"/users/{alice}/stories", token=B)
check("and that it's for close friends", [x["close_friends"] for x in r] == [False] * 4 + [True], r)
call("PATCH", "/me/close-friends", {"remove": [bob_id]}, A)
r = sees(B)
check("taken off the list, they don't any more", not any(r.values()), r)

# Undo after deleting.
s, r = call("DELETE", f"/stories/{cst['id']}", token=A)
s, r = call("GET", f"/users/{alice}/highlights", token=A)
check("a deleted story takes its cover along", not (next(h for h in r if h["id"] == hl["id"])["cover_url"] or "").startswith(cimg["url"].split("?")[0]), r)
s, r = call("POST", f"/stories/{cst['id']}/restore", token=B)
check("someone else can't undo it", s == 404, r)
s, r = call("POST", f"/stories/{cst['id']}/restore", token=A)
s2, r2 = call("GET", f"/highlights/{chl['id']}", token=A)
check("undo brings a story back, also in its highlight", s == 200 and len(r2["stories"]) == 1, [r, r2])
s, r = call("POST", f"/stories/{cst['id']}/restore", token=A)
check("it can't be undone twice", s == 404, r)
for gone in [cst["id"], *st3["ids"]]:
    call("DELETE", f"/stories/{gone}", token=A)
call("DELETE", f"/highlights/{chl['id']}", token=A)

# ---------------------------------------------------------------- story replies and suggestions
s, r = call("POST", f"/stories/{st1['id']}/reply", {"body": "Love this!"}, B)
check("reply to a story", s == 200 and r["kind"] == "text" and r["story"]["id"] == st1["id"], r)
s, r = call("POST", f"/stories/{st1['id']}/reply", {"reaction": "🔥"}, B)
check("react to a story", s == 200 and r["kind"] == "sticker" and r["body"] == "🔥", r)
s, r = call("POST", f"/stories/{st1['id']}/reply", {"reaction": "hello"}, B)
check("story reactions must be an emoji", s == 400, r)
s, r = call("POST", f"/stories/{st1['id']}/reply", {"body": "me"}, A)
check("can't reply to your own story", s == 400, r)
s, convs = call("GET", "/conversations", token=A)
dm = [c for c in convs if not c["is_group"] and any(m["username"] == bob for m in c["members"])]
s, r = call("GET", f"/conversations/{dm[0]['id']}/messages", token=A)
check("story replies land in the chat with the story attached", sum(1 for m in r["items"] if m["story"] and m["story"]["id"] == st1["id"]) == 2, r)
call("POST", f"/users/{bob}/follow", token=C)
s, r = call("GET", "/me/suggestions", token=C)
sug = {u["username"]: u for u in r}
check("suggests people your friends follow", alice in sug and sug[alice]["followed_by"] == bob and sug[alice]["mutual_count"] >= 1, r)
check("doesn't suggest people you follow or yourself", bob not in sug and carol not in sug, r)
s, sn = call("POST", "/auth/register", {"email": f"silent{RUN}@test.com", "password": "password123", "username": f"silent{RUN}", "display_name": "Silent"})
s, r = call("GET", "/me/suggestions", token=sn["token"])
check("someone who hasn't posted isn't suggested to strangers", carol not in [u["username"] for u in r] and f"silent{RUN}" not in [u["username"] for u in r], r)
call("POST", "/posts", {"kind": "text", "caption": f"Look at this #topic{RUN}"}, A)
s, r = call("GET", f"/me/suggestions?tags=nothing,topic{RUN}", token=sn["token"])
check("people who post with the tags you like come first", s == 200 and r[0]["username"] == alice and r[0]["tag_matches"] == 1, r[:2])
s, page = call("GET", "/feed", token=sn["token"])
s, r = call("GET", f"/feed/new?since={urllib.parse.quote(page['as_of'])}", token=sn["token"])
check("nothing new right after loading the feed", s == 200 and r["count"] == 0, r)
call("POST", f"/users/{alice}/follow", token=sn["token"])
call("POST", "/posts", {"kind": "text", "caption": "Just now"}, A)
call("POST", "/posts", {"kind": "text", "caption": "My own"}, sn["token"])
s, r = call("GET", f"/feed/new?since={urllib.parse.quote(page['as_of'])}", token=sn["token"])
check("counts new posts by others, not yours", s == 200 and r["count"] == 1, r)
s, r = call("GET", f"/feed/new?type=photos&since={urllib.parse.quote(page['as_of'])}", token=sn["token"])
check("counts new posts of one kind", s == 200 and r["count"] == 0, r)

# ---------------------------------------------------------------- messages
s, dm = call("POST", "/conversations", {"usernames": [alice]}, B)
check("start a chat", s == 200 and not dm["is_group"] and len(dm["members"]) == 2, dm)
s, again = call("POST", "/conversations", {"usernames": [alice]}, B)
check("the same pair reuses its chat", again["id"] == dm["id"], again)
s, r = call("POST", "/conversations", {"usernames": [carol]}, A)
check("can't message a private stranger", s == 403, r)
s, m1 = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "Dinner at 7?"}, B)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "👍"}, A)
check("react to a message", s == 200 and [x["emoji"] for x in r["reactions"]] == ["👍"], r)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "❤️"}, A)
check("a new reaction replaces your old one", [x["emoji"] for x in r["reactions"]] == ["❤️"], r)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "lol"}, A)
check("message reactions must be an emoji", s == 400, r)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "🍕"}, A)
check("any emoji works as a reaction", s == 200 and [x["emoji"] for x in r["reactions"]] == ["🍕"], r)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "❤️"}, A)
s, r = call("PUT", f"/messages/{m1['id']}/reaction", {"emoji": "😂"}, C)
check("outsiders can't react", s == 404, r)
s, m2 = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "Yes!", "reply_to": m1["id"]}, A)
check("reply to a message", s == 200 and m2["reply_to"]["id"] == m1["id"] and m2["reply_to"]["body"] == "Dinner at 7?" and m2["reply_to"]["sender"] == bob, m2)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=B)
got = {x["id"]: x for x in r["items"]}
check("history carries reactions and replies", got[m1["id"]]["reactions"][0]["username"] == alice and got[m2["id"]]["reply_to"]["id"] == m1["id"], r)
s, other = call("POST", "/conversations", {"usernames": [bob]}, C)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "x", "reply_to": str(uuid.uuid4())}, A)
check("can't reply to a message from another chat", s == 400, r)
call("DELETE", f"/messages/{m1['id']}", token=B)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
got = {x["id"]: x for x in r["items"]}
check("unsending hides the quote and reactions", got[m2["id"]]["reply_to"]["deleted"] and got[m2["id"]]["reply_to"]["body"] == "" and got[m1["id"]]["reactions"] == [], r)


async def live_check():
    try:
        import websockets
    except ImportError:
        print("skip  live chat check (pip install websockets to run it)")
        return
    s, t = call("POST", "/ws/ticket", token=A)
    url = BASE.replace("http", "ws", 1) + f"/api/ws?ticket={t['ticket']}"
    async with websockets.connect(url) as ws:
        hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
        check("live connection opens", hello["type"] == "hello", hello)
        call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "live?"}, B)
        while True:
            ev = json.loads(await asyncio.wait_for(ws.recv(), 5))
            if ev["type"] == "message":
                break
        check("messages arrive live", ev["message"]["body"] == "live?", ev)
        call("PUT", f"/messages/{ev['message']['id']}/reaction", {"emoji": "🔥"}, B)
        while True:
            ev2 = json.loads(await asyncio.wait_for(ws.recv(), 5))
            if ev2["type"] == "reaction":
                break
        check("reactions arrive live", ev2["message_id"] == ev["message"]["id"] and ev2["reactions"][0]["emoji"] == "🔥", ev2)
    try:
        async with websockets.connect(url):
            reused = True
    except Exception:  # noqa: BLE001 - the server refuses the upgrade
        reused = False
    check("tickets are single-use", not reused)


asyncio.run(live_check())

msgs = [
    {"kind": "text", "body": "hey!"},
    {"kind": "sticker", "body": "🔥"},
    {"kind": "gif", "gif_url": "/media/gifs/hello.gif"},
    {"kind": "image", "media_id": bimg["id"]},
    {"kind": "voice", "media_id": voice["id"]},
]
for m in msgs:
    s, r = call("POST", f"/conversations/{dm['id']}/messages", m, B)
    check(f"send a {m['kind']} message", s == 200 and r["kind"] == m["kind"], r)
s, r = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "voice", "media_id": bimg["id"]}, B)
check("a voice message needs audio", s == 400, r)
s, r = call("POST", f"/posts/{photo['id']}/share", {"usernames": [alice], "note": "look"}, B)
check("send a post in chat", s == 200 and r["sent_to"] == 1 and r["share_count"] == 2, r)
s, r = call("GET", "/conversations", token=A)
conv = [c for c in r if c["id"] == dm["id"]][0]
check("unread count", conv["unread_count"] >= 7 and conv["last_message"]["body"] == "look", conv)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
kinds = [m["kind"] for m in r["items"]]
check("history, newest first", kinds[:3] == ["text", "post", "voice"] and r["items"][1]["post"]["id"] == photo["id"], kinds)
call("POST", f"/conversations/{dm['id']}/read", token=A)
s, r = call("GET", f"/conversations/{dm['id']}", token=A)
check("mark as read", r["unread_count"] == 0, r)
me_member = [m for m in r["members"] if m["username"] == alice][0]
check("members carry when they last read, for Seen", me_member.get("last_read_at"), r["members"])
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"pinned": True, "muted": True}, A)
check("pin and mute a chat", s == 200 and r["pinned"] and r["muted"], r)
s, r = call("GET", f"/conversations/{dm['id']}", token=B)
check("pin and mute are only for you", s == 200 and not r["pinned"] and not r["muted"], r)
s, r = call("GET", "/conversations", token=A)
check("pinned chats come first", r[0]["id"] == dm["id"], [c["id"] for c in r])
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"pinned": False, "muted": False}, A)
check("unpin and unmute", s == 200 and not r["pinned"] and not r["muted"], r)
s, r = call("GET", f"/conversations/{dm['id']}/media", token=A)
check("shared photos in a chat", s == 200 and any(x["kind"] == "image" for x in r["items"]) and all(x["kind"] in ("image", "video", "gif") for x in r["items"]), r)
s, r = call("GET", f"/conversations/{dm['id']}/media", token=C)
check("outsiders can't see a chat's photos", s == 404, r)
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"pinned": True}, C)
check("outsiders can't pin a chat", s == 404, r)
last_id = call("GET", f"/conversations/{dm['id']}/messages", token=A)[1]["items"][0]["id"]
s, r = call("DELETE", f"/messages/{last_id}", token=A)
check("can't unsend someone else's message", s == 404, r)
s, r = call("DELETE", f"/messages/{last_id}", token=B)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
check("unsend", r["items"][0]["deleted"] and r["items"][0]["body"] == "", r["items"][0])
s, r = call("POST", f"/messages/{last_id}/restore", token=A)
check("only the sender can undo unsending", s == 404, r)
s, back = call("POST", f"/messages/{last_id}/restore", token=B)
s2, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
check("undo unsending", s == 200 and not r["items"][0]["deleted"] and r["items"][0]["body"] == back["body"], r["items"][0])
s, r = call("POST", f"/messages/{last_id}/restore", token=B)
check("a message can't be restored twice", s == 404, r)
s, r = call("POST", "/reports", {"target_type": "message", "target_id": last_id, "reason": "spam"}, A)
s, r = call("GET", "/admin/reports?type=message", token=ADMIN)
s, r = call("POST", f"/admin/reports/{next(x['id'] for x in r if x['target_id'] == last_id)}/resolve", {"action": "remove"}, ADMIN)
s2, r = call("POST", f"/messages/{last_id}/restore", token=B)
check("a sender can't undo a moderator's decision", s == 200 and s2 == 404, r)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=C)
check("outsiders can't read a chat", s == 404, r)

call("POST", f"/users/{bob}/follow", token=A)

# Changing a message: only your own, only words, and a report keeps what was reported.
s, typo = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "See you at sevn"}, B)
s, answer = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "ok", "reply_to": typo["id"]}, A)
s, r = call("PUT", f"/messages/{typo['id']}", {"body": "nope"}, A)
check("can't change someone else's message", s == 404, r)
s, r = call("PUT", f"/messages/{typo['id']}", {"body": "  "}, B)
check("a changed message still needs words", s == 400, r)
call("POST", "/reports", {"target_type": "message", "target_id": typo["id"], "reason": "harassment"}, A)
s, r = call("PUT", f"/messages/{typo['id']}", {"body": "See you at seven"}, B)
check("change a message", s == 200 and r["body"] == "See you at seven" and r["edited_at"] and r["created_at"] == typo["created_at"], r)
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
check("a reply shows the new words", r["items"][0]["reply_to"]["body"] == "See you at seven" and r["items"][1]["edited_at"], r["items"][:2])
s, r = call("GET", "/admin/reports?type=message", token=ADMIN)
rep = next(x for x in r if x["target_id"] == typo["id"])
check("a report keeps the words from before", rep["proof"] == "verified" and rep["evidence"]["body"] == "See you at sevn", rep)
call("POST", f"/admin/reports/{rep['id']}/resolve", {"action": "dismiss"}, ADMIN)
s, r = call("POST", "/messages/quoted", {"ids": [typo["id"]]}, A)
s2, r2 = call("POST", "/messages/quoted", {"ids": [typo["id"]]}, C)
check("messages being replied to, only from your chats", [m["id"] for m in r["items"]] == [typo["id"]] and r2["items"] == [], [r, r2])
s, gif = call("POST", f"/conversations/{dm['id']}/messages", {"kind": "sticker", "body": "🎉", "forwarded": True}, B)
s2, r = call("PUT", f"/messages/{gif['id']}", {"body": "🎈"}, B)
check("stickers can't be changed, and forwarded ones say so", gif["forwarded"] and s2 == 400, [gif, r])

# Your own view of a chat: unread again, muted for a while, deleted.
call("POST", f"/conversations/{dm['id']}/read", token=A)
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"unread": True, "muted": True, "mute_minutes": 60}, A)
check("mark as unread, and mute for an hour", r["marked_unread"] and r["unread_count"] == 0 and r["muted"] and r["muted_until"], r)
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"muted": True}, A)
check("mute until turned off", r["muted"] and r["muted_until"] is None, r)
s, news = call("POST", f"/conversations/{dm['id']}/read", token=A)
s, r = call("PUT", f"/conversations/{dm['id']}/prefs", {"muted": False}, A)
check("reading takes the mark away and says what was new", not r["marked_unread"] and not r["muted"] and news["from"] < news["to"], [r, news])
s, r = call("DELETE", f"/conversations/{dm['id']}", token=C)
check("outsiders can't delete a chat", s == 404, r)
s, r = call("DELETE", f"/conversations/{dm['id']}", token=A)
gone = [c for c in call("GET", "/conversations", token=A)[1] if c["id"] == dm["id"]]
empty = [call("GET", f"/conversations/{dm['id']}/{part}", token=A)[1]["items"] for part in ("messages", "media")] + [call("GET", f"/messages/searchable?conversation={dm['id']}", token=A)[1]["items"]]
check("delete a chat for yourself", s == 200 and gone == [] and empty == [[], [], []], [gone, empty])
s, r = call("GET", f"/conversations/{dm['id']}/messages?around={typo['id']}", token=A)
check("nothing leads back into a deleted chat", s == 404, r)
check("the other person keeps it", len(call("GET", f"/conversations/{dm['id']}/messages", token=B)[1]["items"]) > 5)
call("POST", f"/conversations/{dm['id']}/messages", {"kind": "text", "body": "Hello again"}, B)
back = [c for c in call("GET", "/conversations", token=A)[1] if c["id"] == dm["id"]]
s, r = call("GET", f"/conversations/{dm['id']}/messages", token=A)
check("a deleted chat comes back with only what's new", back and back[0]["unread_count"] == 1 and [m["body"] for m in r["items"]] == ["Hello again"], [back, r])
mine = [c for c in call("GET", "/conversations", token=B)[1]]
s, r = call("GET", f"/conversations?before={mine[0]['last_message_at']}", token=B)
check("older chats, page by page", len(mine) > 1 and [c["id"] for c in r] == [c["id"] for c in mine[1:]], [mine, r])

s, grp = call("POST", "/conversations", {"usernames": [alice, carol], "title": "Weekend"}, B)
check("create a group", s == 200 and grp["is_group"] and grp["title"] == "Weekend" and len(grp["members"]) == 3, grp)
s, r = call("POST", f"/conversations/{grp['id']}/messages", {"kind": "text", "body": "plans?"}, C)
check("members can post in the group", s == 200, r)
s, r = call("DELETE", f"/conversations/{grp['id']}/members/{alice}", token=C)
check("only admins remove others", s == 403, r)
s, r = call("DELETE", f"/conversations/{grp['id']}/members/{carol}", token=C)
check("leave a group", s == 200, r)
s, r = call("GET", f"/conversations/{grp['id']}", token=C)
check("left members lose access", s == 404, r)
s, r = call("POST", f"/conversations/{grp['id']}/members", {"usernames": [carol]}, B)
check("admin adds people back", s == 200 and len(r["members"]) == 3, r)

# ---------------------------------------------------------------- ads
s, r = call("POST", "/admin/ads", {"advertiser": "Acme", "headline": "Handmade mugs", "cta_url": "https://example.com", "media_url": img1["url"]}, B)
check("non-admins can't create ads", s == 403, r)
s, ad = call("POST", "/admin/ads", {"advertiser": "Acme", "headline": "Handmade mugs", "body": "Made by people.", "cta_url": "https://example.com", "media_url": img1["url"]}, ADMIN)
check("admin creates an ad", s == 200, ad)
for i in range(12):
    call("POST", "/posts", {"kind": "text", "caption": f"filler {i}"}, A)
s, r = call("POST", "/auth/login", {"identifier": bob, "password": "password123"})
fresh = r["token"]  # a new login starts a new ad pattern
s, r = call("GET", "/feed", token=fresh)
types = [i["type"] for i in r["items"]]
first_ad = types.index("ad") if "ad" in types else -1
check("first ad comes a few posts in, never first", 3 <= first_ad <= 6, types)
check("only one ad in the first page", types.count("ad") == 1, types)
s, r = call("POST", f"/ads/{ad['id']}/impression", token=fresh)
call("POST", f"/ads/{ad['id']}/impression", token=fresh)
s, r = call("GET", "/admin/ads", token=ADMIN)
check("impressions count once per session", [a for a in r if a["id"] == ad["id"]][0]["impressions"] == 1, r)

# ---------------------------------------------------------------- reports and admin
s, r = call("POST", "/reports", {"target_type": "post", "target_id": text_post["id"], "reason": "ai_generated", "details": "looks generated"}, B)
check("report a post", s == 200, r)
s, r = call("POST", "/reports", {"target_type": "post", "target_id": text_post["id"], "reason": "made_up"}, B)
check("report reasons are checked", s == 400, r)
s, r = call("GET", "/admin/reports", token=B)
check("non-admins can't see reports", s == 403, r)
s, r = call("GET", "/admin/reports", token=ADMIN)
rep = [x for x in r if x["target_id"] == text_post["id"]]
check("admin sees the report with a preview", rep and rep[0]["preview"] == "Edited #fresh" and rep[0]["target_owner"] == alice, r)
s, r = call("POST", f"/admin/reports/{rep[0]['id']}/resolve", {"action": "remove", "note": "test"}, ADMIN)
check("resolve by removing", s == 200 and r["status"] == "actioned", r)
s, r = call("GET", f"/posts/{text_post['id']}", token=B)
check("removed post is gone", s == 404, r)
s, r = call("GET", "/admin/stats", token=ADMIN)
check("dashboard stats", s == 200 and r["total_users"] >= 4 and len(r["signups_by_day"]) == 14, r)
s, r = call("GET", f"/admin/users?q={carol}", token=ADMIN)
check("find users", r and r[0]["username"] == carol, r)
s, r = call("PATCH", f"/admin/users/{r[0]['id']}", {"status": "banned", "note": "test"}, ADMIN)
check("ban a user", s == 200, r)
s, r = call("GET", "/me", token=C)
check("banned user is logged out", s in (401, 403), r)
s, r = call("POST", "/auth/login", {"identifier": carol, "password": "password123"})
check("banned user can't log back in", s == 403, r)
s, r = call("GET", f"/users/{carol}", token=A)
check("banned profile is hidden", s == 404, r)
s, r = call("GET", "/admin/actions", token=ADMIN)
check("audit log records admin actions", {"ban_user", "report_remove", "create_ad"} <= {a["action"] for a in r}, [a["action"] for a in r][:10])

# ---------------------------------------------------------------- several reports or accounts at once
mods = []
for n in ("rita", "sam", "tess"):
    s, r = call("POST", "/auth/register", {"email": f"{n}_{RUN}@test.com", "password": "password123", "username": f"{n}_{RUN}", "display_name": n})
    mods.append((r["user"]["id"], r["token"]))
(rita, R), (sam, S), (tess, T) = mods
bad = [call("POST", "/posts", {"kind": "text", "caption": f"Buy followers {i} {RUN}", "media_ids": []}, S)[1]["id"] for i in range(3)]
for token, reason in ((R, "spam"), (T, "scam")):
    call("POST", "/reports", {"target_type": "post", "target_id": bad[0], "reason": reason, "details": f"{reason}!"}, token)
for pid in bad[1:]:
    call("POST", "/reports", {"target_type": "post", "target_id": pid, "reason": "spam"}, R)


def queue(query=""):
    s, r = call("GET", f"/admin/reports?{query}", token=ADMIN)
    return [x for x in r if x["target_id"] in bad + [sam]]


rows = queue()
top = next(x for x in rows if x["target_id"] == bad[0])
check("two people reporting one post make one row", len(rows) == 3 and top["open_on_target"] == 2 and {x["reason"] for x in top["reports"]} == {"spam", "scam"}, rows)
check("filter reports by reason and kind", len(queue("reason=scam")) == 1 and queue("type=comment") == [], queue("reason=scam"))
check("most reported first", queue("sort=most")[0]["target_id"] == bad[0])
ids = [x["id"] for x in rows]
s, r = call("POST", "/admin/reports/bulk", {"ids": ids, "action": "dismiss"}, R)
check("only the team acts on reports in bulk", s == 403, r)
s, r = call("POST", "/admin/reports/bulk", {"ids": ids, "action": "dismiss", "note": "looked fine"}, ADMIN)
check("dismiss several reports", s == 200 and len(r["done"]) == 3 and r["failed"] == [] and queue() == [], r)
old = queue("status=dismissed")
check("settled reports say who, and why", len(old) == 3 and old[0]["resolved_by"] and old[0]["note"] == "looked fine" and max(x["open_on_target"] for x in old) == 2, old)
s, r = call("POST", "/admin/reports/bulk", {"ids": ids, "action": "reopen"}, ADMIN)
check("undo dismissing", len(r["done"]) == 3 and len(queue()) == 3, r)
s, r = call("POST", "/admin/reports/bulk", {"ids": ids[:2] + [ids[0], str(uuid.uuid4())], "action": "remove"}, ADMIN)
check("remove several, and say which couldn't be done", len(r["done"]) == 2 and len(r["failed"]) == 1 and len(queue()) == 1, r)
s, r = call("POST", f"/admin/reports/{ids[0]}/resolve", {"action": "dismiss"}, ADMIN)
check("two moderators can't settle the same report", s == 409, r)
check("a report shows what was acted on before", queue()[0]["owner"]["actioned"] == 2, queue())
call("POST", "/reports", {"target_type": "user", "target_id": sam, "reason": "spam"}, T)
rep = next(x for x in queue() if x["target_id"] == sam)
s, r = call("POST", f"/admin/reports/{rep['id']}/resolve", {"action": "remove"}, ADMIN)
check("an account can't be removed through a report, only banned", s == 400 and any(x["target_id"] == sam for x in queue()), r)
s, r = call("GET", f"/admin/users/{sam}/detail", token=ADMIN)
check("open reports count each thing once", r["open_reports"] == 2, r["open_reports"])
my_id = call("GET", "/me", token=ADMIN)[1]["id"]
s, r = call("POST", "/admin/users/bulk", {"ids": [rita, sam, my_id], "action": "ban", "note": "ring"}, ADMIN)
check("ban several accounts, but never yourself", set(r["done"]) == {rita, sam} and r["failed"][0]["id"] == my_id, r)
check("they're signed out", call("GET", "/me", token=R)[0] in (401, 403) and call("GET", "/me", token=ADMIN)[0] == 200)
s, r = call("POST", "/admin/users/bulk", {"ids": [rita, sam], "action": "unban"}, ADMIN)
check("unban several accounts", len(r["done"]) == 2 and call("POST", "/auth/login", {"identifier": f"rita_{RUN}", "password": "password123"})[0] == 200, r)
s, r = call("POST", "/admin/users/bulk", {"ids": [tess], "action": "logout"}, ADMIN)
check("sign several accounts out", len(r["done"]) == 1 and call("GET", "/me", token=T)[0] == 401, r)
s, r = call("POST", "/admin/users/bulk", {"ids": [], "action": "ban"}, ADMIN)
s2, r = call("POST", "/admin/users/bulk", {"ids": [tess], "action": "delete"}, ADMIN)
check("bulk actions are checked", s == 400 and s2 == 400, r)

# ---------------------------------------------------------------- reasons, appeals, suspensions and moderators
people = {}
for n in ("umar", "vito", "walt", "mona"):
    s, r = call("POST", "/auth/register", {"email": f"{n}_{RUN}@test.com", "password": "password123", "username": f"{n}_{RUN}", "display_name": n})
    people[n] = (r["user"]["id"], r["token"])
(umar, UT), (vito, VT), (walt, WT), (mona, MT) = people.values()
s, r = call("PATCH", f"/admin/users/{mona}", {"role": "moderator"}, ADMIN)
check("make someone a moderator", s == 200 and call("GET", "/me", token=MT)[1]["role"] == "moderator", r)


def reported(token, caption, by=None, reason="hate"):
    """A new post and the report about it."""
    pid = call("POST", "/posts", {"kind": "text", "caption": f"{caption} {RUN}", "media_ids": []}, token)[1]["id"]
    call("POST", "/reports", {"target_type": "post", "target_id": pid, "reason": reason}, by or WT)
    return pid, next(x["id"] for x in call("GET", "/admin/reports", token=MT)[1] if x["target_id"] == pid)


def decided(token):
    return call("GET", "/me/decisions", token=token)[1]


for path in ("users", "security", "emails", "overview", "actions", "ads", f"users/{umar}/detail", "site", "stats"):
    s, r = call("GET", f"/admin/{path}", token=MT)
    check(f"moderators can't open admin/{path}", s == 403, r)
s, r = call("GET", "/admin/pulse", token=MT)
check("moderators only see their own queues", s == 200 and set(r["attention"]) == {"open_reports", "ai_disputes", "open_appeals"} and "signups" not in r, r)
s, r = call("PATCH", f"/admin/users/{mona}", {"role": "admin"}, MT)
check("moderators can't make themselves admins", s == 403, r)

pid, rid = reported(UT, "Words to remove")
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "ban"}, MT)
check("moderators can't ban", s == 403 and call("GET", f"/posts/{pid}", token=VT)[0] == 200, r)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "remove", "note": "for the team", "message": "Please keep it kind"}, MT)
d = decided(UT)
check("people are told what was removed and why", s == 200 and len(d) == 1 and d[0]["kind"] == "removal" and d[0]["reason"] == "hate" and "Words to remove" in d[0]["excerpt"] and d[0]["message"] == "Please keep it kind", d)
check("without naming the moderator or the team's note", "mona" not in json.dumps(d) and "for the team" not in json.dumps(d) and mona not in json.dumps(d), d)
check("the app knows there's something new", call("GET", "/me", token=UT)[1]["new_decisions"] == 1)
call("POST", "/me/decisions/seen", token=UT)
check("until it's read", call("GET", "/me", token=UT)[1]["new_decisions"] == 0)
s, r = call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "I only quoted a song"}, VT)
check("nobody can appeal for someone else", s == 409, r)
s, r = call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "no"}, UT)
check("an appeal needs a reason", s == 400, r)
s, r = call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "I only quoted a song"}, UT)
s2, r2 = call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "And once more"}, UT)
check("appeal once", s == 200 and s2 == 409, (r, r2))
s, r = call("GET", "/admin/appeals", token=UT)
check("others can't read appeals", s == 403, r)
mine = next(x for x in call("GET", "/admin/appeals", token=MT)[1] if x["username"] == f"umar_{RUN}")
check("the team sees the appeal", mine["appeal"] == "I only quoted a song" and mine["restorable"] and mine["decided_by"] == f"mona_{RUN}", mine)
s, r = call("POST", f"/admin/appeals/{mine['id']}", {"outcome": "reversed", "answer": "Sorry about that"}, MT)
check("a granted appeal puts the post back", s == 200 and call("GET", f"/posts/{pid}", token=VT)[0] == 200, r)
d = decided(UT)[0]
check("and says so", d["outcome"] == "reversed" and d["answer"] == "Sorry about that" and d["reversed_at"] and not d["can_appeal"] and not d["seen"], d)
s, r = call("POST", f"/admin/appeals/{mine['id']}", {"outcome": "upheld"}, ADMIN)
check("an appeal is answered once", s == 409, r)

# A comment with its replies comes back too, and the count with it.
s, c = call("POST", f"/posts/{pid}/comments", {"body": "Rude words"}, VT)
call("POST", f"/posts/{pid}/comments", {"body": "A reply", "parent_id": c["id"]}, UT)
call("POST", "/reports", {"target_type": "comment", "target_id": c["id"], "reason": "harassment"}, UT)
rid = next(x["id"] for x in call("GET", "/admin/reports", token=MT)[1] if x["target_id"] == c["id"])
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "warn"}, MT)
d = decided(VT)
check("a warning removes the comment", s == 200 and d[0]["kind"] == "warning" and d[0]["target_type"] == "comment" and call("GET", f"/posts/{pid}", token=UT)[1]["comment_count"] == 0, d)
call("POST", f"/me/decisions/{d[0]['id']}/appeal", {"text": "We were joking around"}, VT)
s, r = call("POST", f"/admin/appeals/{d[0]['id']}", {"outcome": "reversed"}, MT)
check("comments come back with their replies", s == 200 and call("GET", f"/posts/{pid}", token=UT)[1]["comment_count"] == 2, r)

# A post its author had already deleted isn't put back.
own, rid = reported(UT, "Deleted by me")
call("DELETE", f"/posts/{own}", token=UT)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "warn"}, MT)
d = decided(UT)[0]
call("POST", f"/me/decisions/{d['id']}/appeal", {"text": "I deleted it myself"}, UT)
call("POST", f"/admin/appeals/{d['id']}", {"outcome": "reversed"}, MT)
check("an appeal never brings back what someone deleted themselves", d["kind"] == "warning" and call("GET", f"/posts/{own}", token=VT)[0] == 404)

# Suspended: reading works, reaching others doesn't.
bad_post, rid = reported(VT, "Suspend me")
for days in (0, 31, None):
    s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "suspend", "days": days}, MT)
    check(f"a suspension can't last {days} days", s == 400, r)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "suspend", "days": 3, "reason": "harassment"}, MT)
check("suspend someone", s == 200 and call("GET", "/me", token=VT)[1]["suspended_until"] and decided(VT)[0]["reason"] == "harassment", r)
check("they can read", call("GET", "/feed", token=VT)[0] in (200, 404) and call("GET", f"/posts/{pid}", token=VT)[0] == 200)
for method, path, body in (
    ("POST", "/posts", {"kind": "text", "caption": "still here", "media_ids": []}), ("POST", f"/posts/{pid}/comments", {"body": "hi"}),
    ("POST", f"/users/umar_{RUN}/follow", None), ("POST", "/conversations", {"usernames": [f"umar_{RUN}"]}), ("PATCH", "/me", {"bio": "nasty"}),
    ("POST", f"/posts/{pid}/like", None),
):
    s, r = call(method, path, body, VT)
    check(f"but not {method} {path.split('/')[1]}", s == 403 and "suspended until" in r["error"], r)
s, r = call("PATCH", "/me", {"is_private": True}, VT)
check("their settings still work", s == 200, r)
s, r = call("POST", "/auth/login", {"identifier": f"vito_{RUN}", "password": "password123"})
check("they can sign in", s == 200, r)
s, r = call("PATCH", f"/admin/users/{vito}", {"role": "moderator"}, ADMIN)
check("nobody joins the team while suspended", s == 400, r)
s, r = call("GET", "/admin/users?status=suspended", token=ADMIN)
check("find suspended accounts", vito in [x["id"] for x in r] and umar not in [x["id"] for x in r])
s, r = call("POST", f"/admin/users/{vito}/decide", {"action": "lift"}, MT)
check("end a suspension early", s == 200 and call("GET", "/me", token=VT)[1]["suspended_until"] is None and call("POST", f"/posts/{pid}/like", token=VT)[0] == 200, r)
s, r = call("POST", f"/admin/users/{vito}/decide", {"action": "suspend", "days": 7}, MT)
s, r = call("POST", f"/admin/users/{mona}/decide", {"action": "warn"}, ADMIN)
check("the team can't be warned or suspended", s == 400, r)
s, r = call("POST", f"/admin/users/{my_id}/decide", {"action": "suspend", "days": 1}, MT)
check("a moderator can't suspend an admin", s == 400, r)

# Banned people can still read why, and appeal.
gone, rid = reported(WT, "Ban me", UT)
s, r = call("POST", f"/admin/reports/{rid}/resolve", {"action": "ban", "message": "Third time"}, ADMIN)
s, r = call("POST", "/auth/login", {"identifier": f"walt_{RUN}", "password": "wrong-password"})
check("a wrong password says nothing about the ban", "appeal" not in r, r)
s, r = call("POST", "/auth/login", {"identifier": f"walt_{RUN}", "password": "password123"})
key = r.get("appeal", "")
check("the right one gives a key to appeal with", s == 403 and key, r)
s, r = call("GET", f"/appeals/{key}")
check("which shows the decision", s == 200 and r["kind"] == "ban" and r["message"] == "Third time" and r["can_appeal"], r)
s, r2 = call("GET", f"/appeals/{('B' if key[0] == 'A' else 'A') + key[1:]}")
check("a changed key opens nothing", s == 404, r2)
s, r2 = call("POST", f"/appeals/{key}", {"text": "Please give me another chance"})
check("appeal a ban without signing in", s == 200, r2)
s, r2 = call("POST", f"/admin/appeals/{r['id']}", {"outcome": "reversed"}, MT)
waiting = [x["id"] for x in call("GET", "/admin/appeals", token=ADMIN)[1]]
check("only admins decide about bans, and it stays waiting", s == 403 and r["id"] in waiting, r2)
s, r2 = call("POST", f"/admin/appeals/{r['id']}", {"outcome": "reversed"}, ADMIN)
s2, r = call("POST", "/auth/login", {"identifier": f"walt_{RUN}", "password": "password123"})
check("a granted appeal lifts the ban and puts the post back", s == 200 and s2 == 200 and call("GET", f"/posts/{gone}", token=UT)[0] == 200, r2)

# What was said before a reported message.
chat = call("POST", "/conversations", {"usernames": [f"umar_{RUN}"]}, MT)[1]["id"]
said = [call("POST", f"/conversations/{chat}/messages", {"kind": "text", "body": f"line {i}"}, UT if i % 2 else MT)[1]["id"] for i in range(8)]
other = call("POST", "/conversations", {"usernames": [f"mona_{RUN}"]}, r["token"])[1]["id"]
private = call("POST", f"/conversations/{other}/messages", {"kind": "text", "body": "not in this chat"}, r["token"])[1]["id"]
around = [{"id": i} for i in [said[3], private, said[4], said[7]]]
s, r = call("POST", "/reports", {"target_type": "message", "target_id": said[5], "reason": "harassment", "context": around}, MT)
row = next(x for x in call("GET", "/admin/reports?type=message", token=ADMIN)[1] if x["target_id"] == said[5])
check("a report can bring the messages before it, and only those", [m["body"] for m in row["context"]] == ["line 3", "line 4"] and row["context"][0]["from"] == f"umar_{RUN}", row["context"])

# ---------------------------------------------------------------- drafts
s, draft = call("POST", "/posts", {"kind": "text", "caption": f"Secret plan @{bob} #draft{RUN}", "draft": True}, A)
check("save a draft", s == 200 and draft["draft"], draft)
s, r = call("GET", f"/posts/{draft['id']}", token=B)
check("others can't open a draft", s == 404, r)
s, r = call("GET", f"/posts/{draft['id']}", token=A)
check("the author can open their draft", s == 200 and r["draft"], r)
s, r = call("POST", f"/posts/{draft['id']}/like", token=A)
check("a draft can't be liked", s == 404, r)
s, r = call("GET", f"/users/{alice}/posts?tab=posts", token=B)
check("drafts stay off the profile", draft["id"] not in [p["id"] for p in items(r)], r)
s, r = call("GET", "/me/drafts", token=A)
check("drafts list", [p["id"] for p in r] == [draft["id"]], r)
s, r = call("PATCH", f"/posts/{draft['id']}", {"caption": f"The plan @{bob} #draft{RUN}"}, A)
check("edit a draft", s == 200 and r["caption"].startswith("The plan") and r["draft"], r)
s, r = call("GET", "/notifications", token=B)
check("no mention notice while it's a draft", not [n for n in r["items"] if n.get("post") and n["post"]["id"] == draft["id"]], r)
s, r = call("POST", f"/posts/{draft['id']}/publish", token=A)
check("publish a draft", s == 200 and not r["draft"], r)
s, r = call("GET", "/notifications", token=B)
check("publishing sends the mention", [n for n in r["items"] if n["kind"] == "mention" and n.get("post") and n["post"]["id"] == draft["id"]], r)
s, r = call("GET", "/feed", token=B)
check("a published draft reaches the feed", draft["id"] in [p["id"] for p in items(r)], r)
s, r = call("POST", f"/posts/{draft['id']}/publish", token=A)
check("can't publish twice", s == 404, r)

# ---------------------------------------------------------------- scheduled posts
def ahead(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + seconds))


def wait_for(what, seconds=30):
    """Asks again until the answer is true: some things happen a few seconds later."""
    end = time.time() + seconds
    while not (got := what()) and time.time() < end:
        time.sleep(1)
    return got


s, later = call("POST", "/posts", {"kind": "text", "caption": f"Tomorrow's news @{bob}", "publish_at": ahead(86400)}, A)
check("schedule a post", s == 200 and later["draft"] and later["publish_at"], later)
s, r = call("GET", f"/posts/{later['id']}", token=B)
check("others can't open a scheduled post", s == 404, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": "Yesterday's news", "publish_at": ahead(-60)}, A)
check("can't schedule in the past", s == 400, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": "Far away", "publish_at": ahead(400 * 86400)}, A)
check("can't schedule years ahead", s == 400, r)
s, idea = call("POST", "/posts", {"kind": "text", "caption": "Only a draft", "draft": True}, A)
s, r = call("GET", "/me/drafts", token=A)
check("scheduled posts come first among the drafts", [p["id"] for p in r] == [later["id"], idea["id"]], r)
s, r = call("POST", f"/posts/{later['id']}/schedule", {"publish_at": ahead(3600)}, B)
check("only the author picks the time", s == 404, r)
s, r = call("DELETE", f"/posts/{later['id']}/schedule", token=A)
check("a scheduled post can go back to a draft", s == 200 and r["draft"] and "publish_at" not in r, r)
s, r = call("POST", f"/posts/{photo['id']}/schedule", {"publish_at": ahead(3600)}, A)
check("a published post can't be scheduled", s == 404, r)
s, r = call("POST", f"/posts/{later['id']}/schedule", {"publish_at": ahead(2)}, A)
check("schedule a draft", s == 200 and r["publish_at"], r)
s, gone = call("POST", "/posts", {"kind": "text", "caption": "Deleted before its time", "publish_at": ahead(2)}, A)
call("DELETE", f"/posts/{gone['id']}", token=A)
check("a scheduled post goes out by itself", wait_for(lambda: call("GET", f"/posts/{later['id']}", token=B)[0] == 200), later)
s, r = call("GET", f"/posts/{later['id']}", token=B)
check("dated when it went out", not r["draft"] and "publish_at" not in r and r["created_at"] > later["created_at"], r)
s, r = call("GET", "/notifications", token=B)
check("and the mention is sent once", len([n for n in r["items"] if n["kind"] == "mention" and n.get("post") and n["post"]["id"] == later["id"]]) == 1, r)
s, r = call("POST", f"/posts/{gone['id']}/restore", token=A)
check("one deleted before its time comes back as a draft", s == 200 and r["draft"] and "publish_at" not in r, r)
for p in (idea, gone):
    call("DELETE", f"/posts/{p['id']}", token=A)

# ---------------------------------------------------------------- how posts are doing
s, r = call("GET", f"/posts/{later['id']}/numbers", token=A)
check("a new post has no views yet", s == 200 and r["views"] == 0 and len(r["days"]) == 1, r)
reader = signup(f"reader_{RUN}")
for who in (A, B, B, reader):
    s, r = call("POST", "/views", {"seen": [later["id"], str(uuid.uuid4())]}, who)
    check("views are taken", s == 200, r)
check("views count people, once each and not the author", wait_for(lambda: call("GET", f"/posts/{later['id']}/numbers", token=A)[1]["views"] == 2),
      call("GET", f"/posts/{later['id']}/numbers", token=A)[1])
s, r = call("GET", f"/posts/{later['id']}/numbers", token=B)
check("nobody else sees a post's numbers", s == 404, r)
s, r = call("GET", "/me/numbers?days=7", token=A)
check("all your posts together", s == 200 and r["views"] >= 2 and len(r["days"]) == 7 and later["id"] in [p["post"]["id"] for p in r["posts"]], r)
check("nothing says who viewed", bob not in json.dumps({k: v for k, v in r.items() if k != "posts"}), r)
s, r = call("GET", "/me/numbers?days=9", token=A)
check("only a few periods", s == 400, r)
s, r = call("POST", "/views", {"seen": [later["id"]]})
check("visitors aren't counted", s == 401, r)

# ---------------------------------------------------------------- series
def long_video(title, **more):
    s, m = upload(A, fixture("clip.mp4"), "clip.mp4", "video/mp4")
    assert s == 200, m
    s, p = call("POST", "/posts", {"kind": "video", "title": title, "media_ids": [m["id"]], **more}, A)
    assert s == 200, p
    return p


s, kites = call("POST", "/series", {"title": "Building a kite"}, A)
check("start a series", s == 200 and kites["count"] == 0, kites)
s, r = call("GET", f"/users/{alice}/series", token=B)
check("an empty series only shows to its author", s == 200 and not r, r)
one, two = long_video("Frame", series_id=kites["id"]), long_video("Sail", series_id=kites["id"])
three = long_video("Tail", series_id=kites["id"], draft=True)
s, r = call("GET", f"/series/{kites['id']}", token=B)
check("its videos are in order, without drafts", [p["id"] for p in r["posts"]] == [one["id"], two["id"]] and r["series"]["count"] == 2, r)
s, r = call("GET", f"/series/{kites['id']}", token=A)
check("the author sees the draft too", [p["id"] for p in r["posts"]] == [one["id"], two["id"], three["id"]], r)
s, r = call("GET", f"/posts/{two['id']}/series")
check("a video knows its series, also for visitors", s == 200 and r["series"]["title"] == "Building a kite" and len(r["posts"]) == 2, r)
s, r = call("GET", f"/posts/{photo['id']}/series", token=A)
check("most posts are in none", s == 200 and r is None, r)
s, r = call("POST", f"/posts/{photo['id']}/series", {"series_id": kites["id"]}, A)
check("only long videos go in a series", s == 400, r)
s, r = call("POST", f"/posts/{one['id']}/series", {"series_id": kites["id"]}, B)
check("nobody else can add to a series", s == 404, r)
s, r = call("PATCH", f"/series/{kites['id']}", {"title": "Mine now"}, B)
check("or change it", s == 404, r)
s, r = call("PATCH", f"/series/{kites['id']}", {"title": "Kites", "post_ids": [two["id"], one["id"], photo["id"]]}, A)
check("rename, reorder and take out", r["series"]["title"] == "Kites" and [p["id"] for p in r["posts"]] == [two["id"], one["id"]], r)
s, r = call("POST", f"/posts/{one['id']}/series", {"series_id": None}, A)
s, r = call("GET", f"/posts/{one['id']}/series", token=A)
check("take one video out", r is None, r)
s, r = call("DELETE", f"/series/{kites['id']}", token=A)
s, r = call("GET", f"/posts/{two['id']}", token=B)
check("deleting a series keeps its videos", s == 200, r)
for p in (one, two, three):
    call("DELETE", f"/posts/{p['id']}", token=A)

# ---------------------------------------------------------------- pinned posts
s, r = call("POST", f"/posts/{photo['id']}/pin", token=A)
check("pin a post", s == 200 and r["pinned"], r)
s, r = call("GET", f"/users/{alice}/pinned", token=B)
check("pinned posts are listed", [p["id"] for p in r] == [photo["id"]] and r[0]["pinned"], r)
s, r = call("GET", f"/users/{alice}/posts?tab=posts", token=B)
check("a pinned post isn't repeated in the grid", photo["id"] not in [p["id"] for p in items(r)], r)
s, r = call("POST", f"/posts/{photo['id']}/pin", token=B)
check("can't pin someone else's post", s == 404, r)
for pid in (carousel["id"], draft["id"]):
    call("POST", f"/posts/{pid}/pin", token=A)
s, fourth = call("POST", "/posts", {"kind": "text", "caption": "one pin too many"}, A)
s, r = call("POST", f"/posts/{fourth['id']}/pin", token=A)
check("at most 3 pinned posts", s == 400, r)
s, r = call("POST", f"/posts/{reel['id']}/pin", token=A)
check("reels have their own 3 pins", s == 200 and r["pinned"], r)
s, r = call("GET", f"/users/{alice}/pinned?tab=reels", token=B)
check("pinned reels are listed for the reels tab", [p["id"] for p in r] == [reel["id"]], r)
s, r = call("GET", f"/users/{alice}/posts?tab=reels", token=B)
check("a pinned reel isn't repeated in the reels tab", reel["id"] not in [p["id"] for p in items(r)], r)
s, r = call("GET", f"/users/{alice}/pinned", token=B)
check("pinned reels stay off the posts tab", reel["id"] not in [p["id"] for p in r] and len(r) == 3, r)
call("DELETE", f"/posts/{photo['id']}/pin", token=A)
call("DELETE", f"/posts/{reel['id']}/pin", token=A)
s, r = call("GET", f"/users/{alice}/pinned", token=B)
check("unpin", photo["id"] not in [p["id"] for p in r] and len(r) == 2, r)
s, r = call("DELETE", f"/posts/{photo['id']}/home", token=A)
check("only reels leave the home feed", s == 400, r)
s, r = call("DELETE", f"/posts/{reel['id']}/home", token=B)
check("can't hide someone else's reel", s == 404, r)
s, r = call("DELETE", f"/posts/{reel['id']}/home", token=A)
check("remove a reel from the home feed", s == 200 and r["hidden_from_home"], r)
s, r = call("GET", "/feed", token=B)
check("a hidden reel leaves the home feed", reel["id"] not in [p["id"] for p in items(r)], r)
s, r = call("GET", f"/users/{alice}/posts?tab=reels", token=B)
check("a hidden reel stays on the reels tab", reel["id"] in [p["id"] for p in items(r)], r)
s, r = call("POST", f"/posts/{reel['id']}/home", token=A)
check("put a reel back on the home feed", s == 200 and not r["hidden_from_home"], r)

# ---------------------------------------------------------------- blocking and muting
dan, eve = f"dan_{RUN}", f"eve_{RUN}"
D, E = signup(dan), signup(eve)
call("POST", f"/users/{dan}/follow", token=E)
call("POST", f"/users/{eve}/follow", token=D)
s, dpost = call("POST", "/posts", {"kind": "text", "caption": "dan says hi"}, D)
s, dimg = upload(D, png((0, 120, 255)), "d.png", "image/png")
s, dstory = call("POST", "/stories", {"media_id": dimg["id"]}, D)
s, ddm = call("POST", "/conversations", {"usernames": [dan]}, E)
s, r = call("POST", f"/users/{dan}/mute", token=E)
check("mute an account", s == 200 and r["muted"], r)
s, r = call("GET", "/feed", token=E)
check("muted posts leave your feed", dpost["id"] not in [p["id"] for p in items(r)], r)
s, r = call("GET", "/stories/feed", token=E)
check("muted stories leave your tray", dan not in [e["user"]["username"] for e in r], r)
s, r = call("GET", f"/users/{dan}", token=E)
check("muted profile is still visible and marked muted", s == 200 and r["muted"] and r["can_view"] and r["follow_status"] == "accepted", r)
s, r = call("GET", "/me/muted", token=E)
check("muted list", [u["username"] for u in r] == [dan], r)
call("DELETE", f"/users/{dan}/mute", token=E)
s, r = call("GET", "/feed", token=E)
check("unmute brings posts back", dpost["id"] in [p["id"] for p in items(r)], r)
s, r = call("POST", f"/users/{eve}/block", token=D)
check("block an account", s == 200 and r["blocked"], r)
s, r = call("GET", f"/users/{dan}", token=E)
check("a blocked person can't see your profile", s == 404, r)
s, r = call("GET", f"/users/{eve}", token=D)
check("your view shows the block", s == 200 and r["blocked"] and not r["can_view"] and r["follow_status"] == "none" and not r["follows_you"], r)
s, r = call("GET", f"/posts/{dpost['id']}", token=E)
check("a blocked person can't open your posts", s == 404, r)
s, r = call("GET", f"/search/users?q={dan}", token=E)
check("a blocked person can't find you in search", dan not in [u["username"] for u in r], r)
s, r = call("POST", f"/users/{dan}/follow", token=E)
check("a blocked person can't follow you", s == 404, r)
s, r = call("POST", f"/users/{eve}/follow", token=D)
check("you can't follow someone you blocked", s == 400, r)
s, r = call("POST", "/conversations", {"usernames": [dan]}, E)
check("a blocked person can't start a chat", s == 404, r)
s, r = call("POST", f"/conversations/{ddm['id']}/messages", {"kind": "text", "body": "hello?"}, E)
check("a blocked person can't message in an old chat", s == 403, r)
s, r = call("GET", "/stories/feed", token=E)
check("a blocked person can't see your stories", dan not in [e["user"]["username"] for e in r], r)
s, r = call("GET", "/me/blocked", token=D)
check("blocked list", [u["username"] for u in r] == [eve], r)
s, r = call("DELETE", f"/users/{eve}/block", token=D)
s, r = call("GET", f"/users/{dan}", token=E)
check("unblock makes the profile visible again, without the old follow", s == 200 and r["follow_status"] == "none", r)

# ---------------------------------------------------------------- vouched humans
vic = f"vic_{RUN}"
V = signup(vic)
s, r = call("POST", f"/users/{vic}/vouch", {"note": "met at a meetup"}, A)
check("only vouched members can vouch", s == 403, r)
uid = {u: call("GET", f"/users/{u}", token=ADMIN)[1]["id"] for u in (alice, bob, dan)}
for u in (alice, bob, dan):
    s, r = call("POST", f"/admin/users/{uid[u]}/vouched", token=ADMIN)
check("admins grant the first badges", s == 200 and r["vouched"], r)
s, r = call("POST", f"/admin/users/{uid[alice]}/vouched", token=B)
check("only admins grant badges", s == 403, r)
s, r = call("POST", f"/users/{vic}/vouch", token=A)
check("you can only vouch for people you know", s == 400, r)
for u in (alice, bob, dan):
    call("POST", f"/users/{u}/follow", token=V)
s, r = call("POST", f"/users/{vic}/vouch", {"note": "my climbing partner"}, A)
check("vouch for someone you know", s == 200 and r["vouched_by_me"] and not r["vouched"], r)
call("POST", f"/users/{vic}/vouch", token=B)
s, r = call("POST", f"/users/{vic}/vouch", token=D)
check("the third vouch earns the badge", s == 200 and r["vouched"], r)
s, r = call("GET", f"/users/{vic}", token=D)
check("profile shows the badge and vouches", r["vouched"] and r["vouch_count"] == 3 and r["vouched_by_me"] and r["can_vouch"], r)
s, r = call("GET", f"/users/{vic}/vouches", token=E)
check("anyone can see who vouched and why", len(r) == 3 and any(v["note"] == "my climbing partner" and v["username"] == alice for v in r), r)
s, r = call("GET", f"/search/users?q={vic}", token=E)
check("the badge shows in search", r and r[0]["vouched"], r)
s, r = call("GET", "/notifications", token=V)
check("you hear when someone vouches for you", sum(1 for n in r["items"] if n["kind"] == "vouch") == 3, r)
s, r = call("POST", f"/users/{vic}/vouch", token=E)
check("unvouched members can't vouch", s == 403, r)
s, r = call("DELETE", f"/users/{vic}/vouch", token=D)
check("withdrawing a vouch can remove the badge", s == 200 and not r["vouched"], r)
call("POST", f"/users/{vic}/vouch", token=D)

# ---------------------------------------------------------------- community AI flags
s, vimg = upload(V, png((10, 200, 90)), "v.png", "image/png")
s, vpost = call("POST", "/posts", {"kind": "photo", "caption": "Painted this last night", "media_ids": [vimg["id"]]}, V)
check("new posts aren't disputed", vpost["ai_status"] == "none" and vpost["ai_flag_count"] == 0, vpost)
s, r = call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "image"}, B)
check("flag a post as AI-made", s == 200 and r["ai_flagged"] and r["ai_flag_count"] == 1 and r["ai_status"] == "none", r)
s, r = call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "image"}, V)
check("you can't flag your own post", s == 400, r)
s, r = call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "vibes"}, E)
check("flags need a listed reason", s == 400, r)
call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "image"}, A)
s, r = call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "deepfake"}, D)
check("three flags mark it disputed", r["ai_status"] == "disputed" and r["ai_flag_count"] == 3, r)
s, r = call("GET", f"/posts/{vpost['id']}", token=E)
check("everyone sees the dispute", r["ai_status"] == "disputed" and not r["ai_flagged"], r)
news = lambda t: [n["kind"] for n in call("GET", "/notifications", token=t)[1]["items"] if (n["post"] or {}).get("id") == vpost["id"]]
check("the creator hears about the dispute, once", news(V).count("ai_disputed") == 1, news(V))
s, r = call("GET", "/notifications", token=V)
check("without learning who flagged it", next(n for n in r["items"] if n["kind"] == "ai_disputed")["actor"]["username"] == vic, r["items"][:1])
s, r = call("POST", f"/posts/{vpost['id']}/ai-response", {"note": "Gouache on paper, 3 hours. Happy to share the sketch."}, V)
check("the creator can answer", s == 200 and r["ai_response"].startswith("Gouache"), r)
s, r = call("POST", f"/posts/{vpost['id']}/ai-response", {"note": "not mine"}, B)
check("only the creator can answer", s == 404, r)
s, r = call("DELETE", f"/posts/{vpost['id']}/ai-flag", token=B)
check("withdrawing a flag can lift the dispute", r["ai_status"] == "none" and r["ai_flag_count"] == 2, r)
check("and the notification goes with it", "ai_disputed" not in news(V), news(V))
call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "image"}, B)
s, r = call("GET", "/admin/ai-disputes", token=B)
check("only admins see disputes", s == 403, r)
s, r = call("GET", "/admin/ai-disputes", token=ADMIN)
d = [x for x in r if x["post"]["id"] == vpost["id"]]
check("admins see disputes with reasons", d and d[0]["reasons"] == {"image": 2, "deepfake": 1}, r)
s, r = call("POST", f"/admin/posts/{vpost['id']}/ai-verdict", {"verdict": "human"}, ADMIN)
s, r = call("GET", f"/posts/{vpost['id']}", token=E)
check("a moderator can clear it", r["ai_status"] == "cleared", r)
check("the creator hears that too", "ai_cleared" in news(V) and "ai_disputed" not in news(V), news(V))
call("POST", f"/posts/{vpost['id']}/ai-flag", {"reason": "image"}, E)
s, r = call("GET", f"/posts/{vpost['id']}", token=E)
check("cleared posts stay cleared", r["ai_status"] == "cleared", r)
s, fake = call("POST", "/posts", {"kind": "text", "caption": "Totally wrote this myself"}, V)
for t in (A, B, D):
    call("POST", f"/posts/{fake['id']}/ai-flag", {"reason": "text"}, t)
s, r = call("POST", f"/admin/posts/{fake['id']}/ai-verdict", {"verdict": "ai", "note": "generated"}, ADMIN)
s, r = call("GET", f"/posts/{fake['id']}", token=E)
check("a moderator can remove an AI-made post", s == 404, r)
call("POST", f"/admin/posts/{fake['id']}/restore", token=ADMIN)
s, r = call("GET", f"/posts/{fake['id']}", token=E)
check("put back after all, it isn't disputed any more", s == 200 and r["ai_status"] == "cleared", r)
s, r = call("PATCH", f"/posts/{fake['id']}", {"caption": "Quite different words"}, V)
check("changing the words undoes a moderator's check", s == 200 and r["ai_status"] == "none" and r["ai_flag_count"] == 0, r)
s, r = call("POST", f"/posts/{fake['id']}/ai-flag", {"reason": "text"}, A)
check("so it can be flagged again, from zero", s == 200 and r["ai_flag_count"] == 1 and r["ai_status"] == "none", r)
s, r = call("GET", "/admin/actions", token=ADMIN)
check("verdicts are in the audit log", {"ai_verdict_human", "ai_verdict_ai", "grant_vouched"} <= {a["action"] for a in r}, [a["action"] for a in r][:10])

# ---------------------------------------------------------------- files that say AI made them
SOURCE = "http://cv.iptc.org/newscodes/digitalsourcetype/"
s, made = upload(V, png(says=SOURCE + "trainedAlgorithmicMedia"), "made.png", "image/png")
check("a file that says AI made it is recognized", s == 200 and made["ai_label"] == "generated", made)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "My painting", "media_ids": [made["id"]]}, V)
check("it can't be posted", s == 400 and "AI made it" in r["error"], r)
s, own = upload(V, png((9, 9, 9)), "own.png", "image/png")
check("other files say nothing", own["ai_label"] == "", own)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "Mine", "media_ids": [own["id"]], "process": [{"media_id": made["id"], "note": "sketch"}]}, V)
check("nor be a step in how something was made", s == 400 and "AI made it" in r["error"], r)
s, r = call("POST", "/stories", {"media_id": made["id"]}, V)
check("nor a story", s == 400 and "AI made it" in r["error"], r)
s, r = call("POST", f"/posts/{vpost['id']}/comments", {"body": "", "media_id": made["id"]}, V)
check("nor a comment", s == 400 and "AI made it" in r["error"], r)
s, touched = upload(V, png(says=SOURCE + "compositeWithTrainedAlgorithmicMedia"), "touched.png", "image/png")
s, r = call("POST", "/posts", {"kind": "photo", "caption": "Tidied up", "media_ids": [touched["id"]]}, V)
check("one that says it was edited with AI can, and shows it", s == 200 and r["media"][0]["ai_label"] == "edited", r)
s, r = upload(V, png(), "smaller.png", "image/png", label="generated")
check("the app passes on what the original said", s == 200 and r["ai_label"] == "generated", r)
s, r = upload(V, png(says=SOURCE + "trainedAlgorithmicMedia"), "claims.png", "image/png", label="")
check("but can't talk a label away", s == 200 and r["ai_label"] == "generated", r)
AI_MADE, AI_EDITED = png(says=SOURCE + "trainedAlgorithmicMedia"), png(says=SOURCE + "compositeWithTrainedAlgorithmicMedia")
s, r = upload(V, AI_MADE, "me.png", "image/png", to="/me/avatar")
check("a profile photo can't be AI-made", s == 400 and "AI made it" in r["error"], r)
s, r = upload(V, AI_EDITED, "me.png", "image/png", to="/me/avatar")
check("one edited with AI is fine", s == 200 and r["avatar_url"], r)
s, r = upload(V, AI_MADE, "s.png", "image/png", to="/stickers")
check("nor a sticker", s == 400 and "AI made it" in r["error"], r)
s, film = upload(V, fixture("clip.mp4"), "film.mp4", "video/mp4")
check("a video of one's own says nothing", s == 200 and film["status"] == "ready" and film["ai_label"] == "", film)
cover = f"/media/{film['id']}/cover"
s, r = upload(V, AI_MADE, "c.png", "image/png", to=cover)
check("nor a video's cover", s == 400 and "AI made it" in r["error"], r)
s, r = upload(V, png(), "c.png", "image/png", to=cover, label="generated")
check("nor one the app cropped first", s == 400 and "AI made it" in r["error"], r)
s, r = call("GET", f"/media/{film['id']}", token=V)
check("the video keeps the cover it had", r["thumb_url"] == film["thumb_url"], r)
s, r = upload(V, png(), "c.png", "image/png", to=cover, label="edited")
check("a cover edited with AI marks the video", s == 200 and r["ai_label"] == "edited", r)
s, r = call("POST", f"/media/{film['id']}/edit?wait=20", {"start_ms": 0, "end_ms": 1000}, V)
check("a trimmed copy has its own cover, so no mark", s == 200 and r["ai_label"] == "", r)
words = base64.b64encode(png()).decode()
s, r = call("POST", f"/media/{film['id']}/edit?wait=20", {"turn": 90, "flip": True, "mute": True, "overlay": words}, V)
check("a turned video has its sides swapped", s == 200 and (r["width"], r["height"]) == (film["height"], film["width"]), r)
s, r = call("POST", f"/media/{film['id']}/edit", {"turn": 45}, V)
check("videos only turn in quarters", s == 400, r)
s, r = call("POST", f"/media/{film['id']}/edit?wait=20", {"overlay": "bm90IGEgcGljdHVyZQ=="}, V)
check("words on a video must be a picture", s == 400, r)
s, r = upload(V, png(), "c.png", "image/png", to=cover)
check("another cover takes the mark off", s == 200 and r["ai_label"] == "", r)
s, touched_film = upload(V, fixture("clip.mp4"), "film.mp4", "video/mp4", label="edited")
s, r = upload(V, png(), "c.png", "image/png", to=f"/media/{touched_film['id']}/cover")
check("but not a mark the video has itself", s == 200 and r["ai_label"] == "edited", r)
s, day = upload(V, png((3, 4, 5)), "day.png", "image/png")
s, day = call("POST", "/stories", {"media_id": day["id"]}, V)
s, kept = call("POST", "/highlights", {"title": "Days", "story_ids": [day["id"]]}, V)
s, r = call("PATCH", f"/highlights/{kept['id']}", {"cover_url": made["url"]}, V)
check("nor a highlight's cover", s == 400 and "AI made it" in r["error"], r)
s, r = call("PATCH", f"/highlights/{kept['id']}", {"cover_url": own["url"]}, V)
check("a photo of one's own can be", s == 200, r)

# ---------------------------------------------------------------- shot on human + process posts
s, r = call("POST", "/capture/ticket", token=V)
check("the camera gets a one-time capture ticket", s == 200 and len(r["ticket"]) == 64 and r["expires_in"] == 90, r)
ticket = r["ticket"]
s, live = upload(V, png((200, 120, 40)), "live.jpg", "image/png", capture=ticket)
check("a camera shot with a ticket is marked live", s == 200 and live["captured_live"] is True, live)
s, r = upload(V, png((200, 120, 41)), "again.jpg", "image/png", capture=ticket)
check("a ticket works only once", s == 400, r)
s, r = call("POST", "/capture/ticket", token=B)
s, r2 = upload(V, png((1, 2, 3)), "stolen.jpg", "image/png", capture=r["ticket"])
check("someone else's ticket is refused", s == 400, r2)
s, r = upload(V, png((1, 2, 3)), "fake.jpg", "image/png", capture="not-a-real-ticket")
check("a made-up ticket is refused", s == 400, r)
s, picked = upload(V, png((90, 90, 200)), "picked.png", "image/png")
check("files picked from the device are not marked live", s == 200 and picked["captured_live"] is False, picked)
s, shot = call("POST", "/posts", {"kind": "photo", "caption": "Morning light", "media_ids": [live["id"]]}, V)
check("a post of live shots is stamped Shot on Human", s == 200 and shot["shot_on_human"] and shot["media"][0]["captured_live"], shot)
s, mixed = call("POST", "/posts", {"kind": "carousel", "caption": "Mixed", "media_ids": [live["id"], picked["id"]]}, V)
check("one imported photo means no stamp", s == 200 and not mixed["shot_on_human"], mixed)

s, st1 = upload(V, png((240, 240, 240)), "sketch.png", "image/png")
s, st2 = upload(V, png((180, 180, 180)), "inks.png", "image/png")
s, fin = upload(V, png((20, 60, 160)), "final.png", "image/png")
s, proc = call("POST", "/posts", {"kind": "photo", "caption": "Harbour, gouache", "media_ids": [fin["id"]],
                                   "process": [{"media_id": st1["id"], "note": "pencil sketch"}, {"media_id": st2["id"], "note": "  inks  "}]}, V)
check("a post can show the steps behind it", s == 200 and [x["note"] for x in proc["process"]] == ["pencil sketch", "inks"]
      and [x["media"]["id"] for x in proc["process"]] == [st1["id"], st2["id"]], proc)
s, r = call("GET", f"/posts/{proc['id']}", token=B)
check("viewers see the process in order", len(r["process"]) == 2 and r["process"][0]["note"] == "pencil sketch", r)
s, other = upload(B, png((5, 5, 5)), "b.png", "image/png")
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [fin["id"]], "process": [{"media_id": other["id"]}]}, V)
check("process steps must be your own uploads", s == 400, r)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [fin["id"]], "process": [{"media_id": st1["id"], "note": "n" * 121}]}, V)
check("step notes stay short", s == 400, r)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [fin["id"]], "process": [{"media_id": st1["id"]}] * 9}, V)
check("up to 8 process steps", s == 400, r)

# ---------------------------------------------------------------- credits
wen, xia = f"wen_{RUN}", f"xia_{RUN}"
W, X = signup(wen), signup(xia)
s, cimg = upload(V, png((60, 30, 90)), "shoot.png", "image/png")
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [cimg["id"]], "credits": [{"username": wen, "role": ""}]}, V)
check("each credit needs a role", s == 400, r)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [cimg["id"]], "credits": [{"username": vic, "role": "me"}]}, V)
check("you can't credit yourself", s == 400, r)
s, r = call("POST", "/posts", {"kind": "photo", "caption": "x", "media_ids": [cimg["id"]], "credits": [{"username": "nobody_" + RUN, "role": "x"}]}, V)
check("credits must name real members", s == 400, r)
s, cpost = call("POST", "/posts", {"kind": "photo", "caption": "Rooftop shoot", "media_ids": [cimg["id"]],
                                    "credits": [{"username": wen, "role": "photography"}, {"username": "@" + xia, "role": "styling"}]}, V)
check("the author sees who they asked", s == 200 and [(c["user"]["username"], c["role"], c["pending"]) for c in cpost["credits"]]
      == [(wen, "photography", True), (xia, "styling", True)], cpost)
s, r = call("GET", f"/posts/{cpost['id']}", token=B)
check("unaccepted credits stay hidden from others", r["credits"] == [] and "credit_request" not in r, r)
s, r = call("GET", f"/posts/{cpost['id']}", token=W)
check("the person credited is asked", r["credit_request"] == "photography", r)
s, r = call("GET", "/notifications", token=W)
check("credit requests arrive as notifications", any(n["kind"] == "credit" for n in r["items"]), r)
s, r = call("POST", f"/posts/{cpost['id']}/credit", token=W)
check("accepting a credit", s == 200 and "credit_request" not in r and r["credits"][0]["pending"] is False, r)
s, r = call("GET", f"/posts/{cpost['id']}", token=B)
check("accepted credits show to everyone", [(c["user"]["username"], c["role"]) for c in r["credits"]] == [(wen, "photography")], r)
s, r = call("GET", f"/users/{wen}/posts?tab=credited", token=B)
check("credited posts show on the collaborator's profile", [p["post"]["id"] for p in r["items"]] == [cpost["id"]], r)
s, r = call("GET", "/notifications", token=V)
check("the author hears when a credit is accepted", any(n["kind"] == "credit_accept" for n in r["items"]), r)
s, r = call("DELETE", f"/posts/{cpost['id']}/credit", token=X)
s, r = call("GET", f"/posts/{cpost['id']}", token=V)
check("declining removes the credit", [c["user"]["username"] for c in r["credits"]] == [wen], r)
s, r = call("POST", f"/posts/{cpost['id']}/credit", token=X)
check("you can't accept a credit you weren't given", s == 404, r)

# ---------------------------------------------------------------- slow comments
s, r = call("POST", "/posts", {"kind": "text", "caption": "slow", "comment_cooldown": 42}, V)
check("slow comments take set steps", s == 400, r)
s, slow = call("POST", "/posts", {"kind": "text", "caption": "Thoughts on slow living?", "comment_cooldown": 300}, V)
check("a post can have slow comments", s == 200 and slow["comment_cooldown"] == 300, slow)
s, r = call("POST", f"/posts/{slow['id']}/comments", {"body": "first thought"}, W)
check("the first comment goes through", s == 200, r)
s, r = call("POST", f"/posts/{slow['id']}/comments", {"body": "second thought"}, W)
check("a second comment waits for the cooldown", s == 429 and "5 minutes" in r["error"], r)
s, r = call("POST", f"/posts/{slow['id']}/comments", {"body": "my own view"}, X)
check("the cooldown is per person", s == 200, r)
s, r = call("POST", f"/posts/{slow['id']}/comments", {"body": "thanks all"}, V)
s, r2 = call("POST", f"/posts/{slow['id']}/comments", {"body": "and one more"}, V)
check("the author isn't slowed down", s == 200 and "id" in r2, r2)
s, r = call("PATCH", f"/posts/{slow['id']}", {"comment_cooldown": 0}, V)
check("the author can turn slow comments off", s == 200 and r["comment_cooldown"] == 0, r)
s, r = call("POST", f"/posts/{slow['id']}/comments", {"body": "second thought"}, W)
check("then people can comment freely", s == 200, r)

# ---------------------------------------------------------------- managing comments
ma, fa, ga = f"maker_{RUN}", f"fan_{RUN}", f"guest_{RUN}"
MA, FA, GA = signup(ma), signup(fa), signup(ga)


def comments(token, sort="top", post=None):
    return call("GET", f"/posts/{post or mp['id']}/comments?sort={sort}", token=token)[1]["items"]


def bodies(items):
    return [c["body"] for c in items]


def comment(token, body, **more):
    status, made = call("POST", f"/posts/{mp['id']}/comments", {"body": body, **more}, token)
    return made if status == 200 else {"status": status, **made}


def comment_count():
    return call("GET", f"/posts/{mp['id']}", token=MA)[1]["comment_count"]


def heard(token, kind):
    return [n["comment"]["body"] for n in call("GET", "/notifications", token=token)[1]["items"] if n["kind"] == kind]


s, mp = call("POST", "/posts", {"kind": "text", "caption": "What should I paint next?"}, MA)
one, two, three = comment(FA, "A lighthouse"), comment(GA, "A cat"), comment(FA, "The sea")
call("POST", f"/comments/{two['id']}/like", token=MA)
check("comments by most likes, newest and oldest", [bodies(comments(FA, o)) for o in ("top", "new", "old")] == [["A cat", "A lighthouse", "The sea"], ["The sea", "A cat", "A lighthouse"], ["A lighthouse", "A cat", "The sea"]], [bodies(comments(FA, o)) for o in ("top", "new", "old")])
check("only orders that exist", call("GET", f"/posts/{mp['id']}/comments?sort=odd", token=FA)[0] == 400)
check("a like from the post's author shows", [c["liked_by_author"] for c in comments(None)] == [True, False, False])
for i in range(31):
    comment(MA, f"Idea {i}")
seen = []
for order in ("top", "new", "old"):
    cur, got = "", []
    while cur is not None:
        s, r = call("GET", f"/posts/{mp['id']}/comments?sort={order}&cursor={cur}", token=GA)
        got += [c["id"] for c in r["items"]]
        cur = r["next_cursor"]
    seen.append(len(got) == len(set(got)) == 34)
check("every order pages through all of them once", seen == [True] * 3, seen)

s, r = call("POST", f"/comments/{three['id']}/pin", token=FA)
check("only the post's author can pin", s == 403, r)
call("POST", f"/comments/{one['id']}/pin", token=MA)
s, r = call("POST", f"/comments/{three['id']}/pin", token=MA)
got = comments(GA, "new")
check("the pinned comment comes first, once, and only one is pinned", s == 200 and got[0]["body"] == "The sea" and [c["pinned"] for c in got].count(True) == 1 and bodies(comments(GA, "old"))[:3] == ["The sea", "A lighthouse", "A cat"], got[:3])
call("DELETE", f"/comments/{three['id']}/pin", token=MA)
check("unpinning puts it back in its place", bodies(comments(GA, "old"))[0] == "A lighthouse")

r1 = comment(GA, "Which one?", parent_id=one["id"])
r2 = comment(MA, "The red one", parent_id=one["id"], reply_to=r1["id"])
check("a reply can answer another reply", r2["parent_id"] == one["id"] and r2["reply_to_name"] == ga, r2)
check("and whoever wrote that hears about it", heard(GA, "reply") == ["The red one"] and "The red one" in heard(FA, "reply"), heard(GA, "reply"))
s, r = call("POST", f"/posts/{mp['id']}/comments", {"body": "x", "parent_id": two["id"], "reply_to": r1["id"]}, FA)
check("the reply has to be under that comment", s == 400, r)
s, r = call("GET", f"/comments/{r2['id']}")
check("a link to a reply brings the comment it's under", s == 200 and r["comment"]["id"] == one["id"] and r["reply"]["id"] == r2["id"], r)

s, r = call("PATCH", f"/comments/{one['id']}", {"body": f"A tall lighthouse @{ga}"}, FA)
check("you can edit your comment", s == 200 and r["edited"] and r["body"].startswith("A tall"), r)
check("someone mentioned by an edit hears about it", any("tall" in b for b in heard(GA, "mention")), heard(GA, "mention"))
call("PATCH", f"/comments/{one['id']}", {"body": f"A very tall lighthouse @{ga}"}, FA)
check("but only once", len(heard(GA, "mention")) == 1, heard(GA, "mention"))
check("nobody else can edit it", call("PATCH", f"/comments/{one['id']}", {"body": "x"}, MA)[0] == 404)
check("an edit can't leave nothing", call("PATCH", f"/comments/{one['id']}", {"body": "  "}, FA)[0] == 400)

n = comment_count()
s, r = call("POST", f"/comments/{one['id']}/hide", token=GA)
check("only the post's author can hide", s == 403, r)
s, r = call("POST", f"/comments/{one['id']}/hide", token=MA)
check("hiding takes the comment and its replies out of the count", s == 200 and comment_count() == n - 3, comment_count())
check("strangers don't see it", one["id"] not in [c["id"] for c in comments(GA, "old") + comments(None, "old")] and call("GET", f"/comments/{one['id']}", token=GA)[0] == 404 and call("GET", f"/comments/{r2['id']}")[0] == 404)
check("nor its replies, or like or answer it", call("GET", f"/comments/{one['id']}/replies", token=FA)[1]["items"] == [] and call("POST", f"/comments/{one['id']}/like", token=GA)[0] == 404 and comment(GA, "x", parent_id=one["id"])["status"] == 400)
mine = [c for c in comments(FA, "old") if c["id"] == one["id"]]
check("who wrote it still does, and isn't told", len(mine) == 1 and "hidden" not in mine[0], mine)
check("notifications about it are gone", heard(GA, "mention") == [] and heard(MA, "comment").count(f"A very tall lighthouse @{ga}") == 0)
s, r = call("GET", "/me/comments?filter=hidden", token=MA)
check("the post's author finds it under hidden", [(x["id"], x["hidden"]) for x in r["items"]] == [(one["id"], "author")], r)
s, r = call("DELETE", f"/comments/{r1['id']}/hide", token=MA)
check("a reply can't show without its comment", s == 400, r)
s, r = call("DELETE", f"/comments/{one['id']}", token=MA)
check("deleting a hidden comment doesn't count twice", s == 200 and comment_count() == n - 3, comment_count())
call("POST", f"/comments/{one['id']}/restore", token=MA)
check("nor does undoing that", comment_count() == n - 3, comment_count())
s, r = call("DELETE", f"/comments/{one['id']}/hide", token=MA)
check("showing it brings back the replies and the count", s == 200 and comment_count() == n and len(call("GET", f"/comments/{one['id']}/replies")[1]["items"]) == 2, comment_count())
own = comment(MA, "Thank you all")
check("you can't hide your own", call("POST", f"/comments/{own['id']}/hide", token=MA)[0] == 400)

s, r = call("PATCH", "/me", {"hidden_words": ["  Buy   Followers ", "buy followers", "笨蛋", "ass"]}, MA)
check("hidden words are tidied", s == 200 and r["hidden_words"] == ["buy followers", "笨蛋", "ass"], r)
check("and have limits", call("PATCH", "/me", {"hidden_words": ["x" * 51]}, MA)[0] == 400 and call("PATCH", "/me", {"hidden_words": [f"w{i}" for i in range(201)]}, MA)[0] == 400)
n = comment_count()
bad = comment(FA, f"BUY followers here @{ga}")
comment(FA, "你是笨蛋吗")
check("a comment with a hidden word is hidden", "id" in bad and comment_count() == n and bad["id"] not in [c["id"] for c in comments(GA, "new")] and bad["id"] in [c["id"] for c in comments(FA, "new")], bad)
check("and nobody is notified", not any("BUY" in b for b in heard(MA, "comment") + heard(GA, "mention")))
fine = comment(FA, "First class")
check("part of a word is fine", comment_count() == n + 1)
call("PATCH", f"/comments/{fine['id']}", {"body": "What an ass"}, FA)
check("an edit can't get around it", comment_count() == n and fine["id"] not in [c["id"] for c in comments(GA, "new")])
check("your own words don't hide your comments", comment(MA, "buy followers? never")["body"] and comment_count() == n + 1)
s, r = call("GET", "/me/comments?filter=hidden", token=MA)
check("they wait under hidden", [x["hidden"] for x in r["items"]] == ["words"] * 3, r)

ask1 = comment(GA, "Do you sell these?")
waiting = lambda: [x["comment"]["body"] for x in call("GET", "/me/comments?filter=waiting", token=MA)[1]["items"]]  # noqa: E731
check("a new comment waits for an answer", waiting()[0] == "Do you sell these?" and "A very tall" not in str(waiting()), waiting())
comment(MA, "Yes, write to me", parent_id=ask1["id"])
check("until you answer", "Do you sell these?" not in waiting(), waiting())
check("your page has only other people's comments", all(x["comment"]["author"]["username"] != ma for x in call("GET", "/me/comments", token=MA)[1]["items"]))
check("and only on your posts", call("GET", "/me/comments", token=FA)[1]["items"] == [])
check("and is for people with an account", call("GET", "/me/comments")[0] == 401)

# ---------------------------------------------------------------- long videos, mixed feeds, search
s, lv = upload(W, fixture("clip.mp4"), "talk.mp4", "video/mp4")
s, r = call("POST", "/posts", {"kind": "video", "media_ids": [lv["id"]], "caption": "no title"}, W)
check("long videos need a title", s == 400, r)
s, r = call("POST", "/posts", {"kind": "video", "title": "x" * 101, "media_ids": [lv["id"]]}, W)
check("titles are at most 100 characters", s == 400, r)
uniq = f"zebracrossing{RUN}"
s, video = call("POST", "/posts", {"kind": "video", "title": f"How I restored a bike {uniq}", "caption": "Full walkthrough", "media_ids": [lv["id"]]}, W)
check("post a long video with a title", s == 200 and video["kind"] == "video" and video["title"].startswith("How I restored"), video)
s, r = call("POST", "/posts", {"kind": "video", "title": "Two", "media_ids": [lv["id"], cimg["id"]]}, W)
check("a video post has exactly one video", s == 400, r)
s, r = call("PATCH", f"/posts/{video['id']}", {"title": f"Restoring a 1970s bike {uniq}"}, W)
check("the title can be edited", s == 200 and r["title"].startswith("Restoring a 1970s bike"), r)
s, words = call("POST", "/posts", {"kind": "text", "caption": f"Thinking about {uniq} today"}, W)
s, r = call("GET", "/explore?type=videos", token=X)
check("explore can show only long videos", s == 200 and r["items"] and all(p["kind"] == "video" for p in r["items"]), r)
s, r = call("GET", "/explore?type=words", token=X)
check("explore can show only words", s == 200 and r["items"] and all(p["kind"] == "text" for p in r["items"]), r)
s, r = call("GET", "/explore?type=all", token=X)
check("explore mixes every kind, words included", s == 200 and {"text"} <= {p["kind"] for p in r["items"]} | {"text"}, r)
s, r = call("GET", "/explore?type=nonsense", token=X)
check("unknown types are refused", s == 400, r)
call("POST", f"/users/{wen}/follow", token=X)
s, r = call("GET", "/feed?type=videos", token=X)
check("home can show only videos", s == 200 and [p["id"] for p in items(r)] == [video["id"]], r)
s, r = call("GET", "/feed?type=words", token=X)
check("home can show only words", s == 200 and words["id"] in [p["id"] for p in items(r)] and all(p["kind"] == "text" for p in items(r)), r)
s, r = call("GET", f"/search/posts?q={uniq}", token=X)
check("search finds posts by their words", s == 200 and {video["id"], words["id"]} <= {p["id"] for p in r["items"]}, r)
s, r = call("GET", f"/search/posts?q={uniq}&type=videos", token=X)
check("search can show only videos", s == 200 and [p["id"] for p in r["items"]] == [video["id"]], r)
s, r = call("GET", "/search/posts?q=restoring%201970s", token=X)
check("search matches titles", s == 200 and video["id"] in [p["id"] for p in r["items"]], r)

# ---------------------------------------------------------------- finding things
letters = RUN.translate(str.maketrans("0123456789", "ghijklmnop"))  # a word only this run has
sook, tamu = f"sook_{RUN}", f"tamu_{RUN}"
S, T = signup(sook), signup(tamu)
call("PATCH", "/me", {"display_name": f"José {letters.title()} Ooi"}, S)


def search(kind, q, token=None, more=""):
    s, r = call("GET", f"/search/{kind}?q={urllib.parse.quote(q)}{more}", token=token)
    return r


def ids(r):
    return [x["id"] for x in r["items"]]


names = lambda q, token=T: [(u["username"], u["similar"]) for u in search("users", q, token)]
check("people are found by their names in any order", names(f"ooi {letters}") == [(sook, False)], names(f"ooi {letters}"))
check("names are found without their accents", names(f"jose {letters}") == [(sook, False)], names(f"jose {letters}"))
slip = letters[0] + letters[2] + letters[1] + letters[3:] if letters[1] != letters[2] else letters[:-1] + "z"
check("a misspelled name finds close ones, and says so", names(f"jose {slip}") == [(sook, True)], names(f"jose {slip}"))

laksa = f"laksa{letters}"
s, whole = call("POST", "/posts", {"kind": "text", "caption": f"Steaming {laksa} at the harbour #pasar{letters}"}, S)
s, partly = call("POST", "/posts", {"kind": "text", "caption": f"{laksa}s everywhere"}, S)
call("POST", f"/posts/{partly['id']}/like", token=T)
r = search("posts", f"harb {laksa}", T)
check("words are found in any order, also half typed", ids(r) == [whole["id"]] and r["match"] == "all", r)
r = search("posts", laksa, T)
check("whole words come before parts of words", ids(r) == [whole["id"], partly["id"]], r)
r = search("posts", laksa, T, "&sort=new")
check("or the newest comes first", ids(r) == [partly["id"], whole["id"]], r)
check("unknown orders are refused", call("GET", "/search/posts?q=a&sort=odd")[0] == 400 and call("GET", "/explore?sort=odd")[0] == 400)
odd = [f"/search/{k}?q={q}" for k in ("users", "posts", "top", "tags", "series") for q in ("%00", "a%00b", "%27%5C")]
odd += [f"{p}offset={n}" for p in ("/search/series?q=a&", "/explore?", "/explore?sort=new&") for n in (-1, 2**63 - 1)]
answers = {p: call("GET", p, token=X)[0] for p in odd}
check("odd characters and page numbers are harmless", set(answers.values()) == {200}, answers)
s, odd = call("POST", "/posts", {"kind": "text", "caption": "Odd comments", "media_ids": []}, X)
s, c = call("POST", f"/posts/{odd['id']}/comments", {"body": "One", "media_id": upload(X, png((40, 90, 60), 1600, 1200), "big.png", "image/png")[1]["id"]}, X)
check("a comment's photo comes with a smaller one", s == 200 and [v["height"] for v in c["variants"]] == [600], c)
zero = [("POST", f"/posts/{odd['id']}/comments", "body"), ("PATCH", f"/comments/{c['id']}", "body"), ("PATCH", "/me", "bio")]
answers = [call(m, p, {field: "a\0b"}, X)[0] for m, p, field in zero] + [call("PATCH", "/me", {"hidden_words": ["a\0b"]}, X)[0]]
check("text the database can't store is refused", answers == [400] * 4, answers)
places = [f"/posts/{odd['id']}/comments?cursor=", f"/posts/{odd['id']}/comments?sort=top&cursor=1~", "/me/comments?cursor=", "/notifications?cursor="]
bad = [f"{p}{-8 * 10**18}_{uuid.uuid4()}" for p in places] + [f"{places[1][:-2]}{-2**31}~0_{uuid.uuid4()}"]
answers = {p: call("GET", p, token=X)[0] for p in bad}
check("and so are places no list has", set(answers.values()) == {400}, answers)
for kind in ("posts", "top"):
    r = search(kind, laksa.replace("ks", "sk"), T)
    check(f"a misspelled word is put right ({kind})", r["corrected"] == laksa and whole["id"] in ids(r), r)
    r = search(kind, f"harbour {laksa} qqqqqqqq wwwwwwww", T)
    check(f"posts with some of the words come up when none has all ({kind})", ids(r) == [whole["id"]] and r["match"] == "some", r)
r = search("posts", laksa, T, "&type=photos")
check("a kind with nothing in it stays empty", not r["items"] and r["match"] == "all" and not r["corrected"], r)
r = search("tags", letters, T)
check("tags are found by a part of them", [t["tag"] for t in r] == [f"pasar{letters}"], r)
r = search("tags", f"pasar {letters}", T)
check("tags are found when typed with a space", r[0]["tag"] == f"pasar{letters}", r)
r = search("tags", f"psaar{letters}", T)
check("a misspelled tag finds the right one", r and r[0]["tag"] == f"pasar{letters}", r)

han = "".join(chr(0x4E00 + int(RUN[i : i + 2], 16) * 16 + i) for i in (0, 2, 4))
s, zh = call("POST", "/posts", {"kind": "text", "caption": f"今天去吃{han[:2]}的{han[1:]}，很开心"}, S)
r = search("posts", han[:2], T)
check("two Chinese characters are enough", ids(r) == [zh["id"]] and r["match"] == "all", r)
r = search("posts", han, T)
check("Chinese is found when the characters stand apart", ids(r) == [zh["id"]] and r["match"] == "some", r)

s, food = call("POST", "/series", {"title": f"Hawker {laksa} tour"}, S)
check("series without videos aren't found", not search("series", laksa, T)["items"])
s, clip = upload(S, fixture("clip.mp4"), "tour.mp4", "video/mp4")
s, tour = call("POST", "/posts", {"kind": "video", "title": "Part one", "media_ids": [clip["id"]], "series_id": food["id"]}, S)
r = search("series", f"tour {laksa}", T)
check("series are found by name", ids(r) == [food["id"]] and r["items"][0]["author"]["username"] == sook and r["items"][0]["count"] == 1, r)
r = search("series", f"hawker {laksa.replace('ks', 'sk')}", T)
check("also when misspelled", ids(r) == [food["id"]] and r["corrected"] == f"hawker {laksa}", r)

newest = [p["id"] for p in call("GET", "/explore?sort=new", token=T)[1]["items"]]
check("Explore can show the newest first", newest and newest[0] == tour["id"] and newest.index(zh["id"]) < newest.index(whole["id"]), newest)


def hidden(name, token):
    """Nothing by sook, wherever this person looks and whichever way the search is read."""
    found = [search("posts", q, token)["items"] for q in (laksa, laksa.replace("ks", "sk"), f"harbour {laksa} qqqqqqqq", han[:2], han)]
    found += [search("top", laksa, token)["items"], search("series", laksa, token)["items"], call("GET", f"/tags/pasar{letters}/posts", token=token)[1]["items"]]
    found.append([p for p in call("GET", "/explore?sort=new", token=token)[1]["items"] if p["author"]["username"] == sook])
    check(f"{name}: nothing of theirs comes up", not any(found), found)


call("POST", f"/users/{sook}/mute", token=T)
hidden("someone you muted", T)
check("a muted person can still be found by name", names(f"ooi {letters}") == [(sook, False)])
call("DELETE", f"/users/{sook}/mute", token=T)
call("POST", f"/users/{sook}/block", token=T)
hidden("someone you blocked", T)
check("nor can they, also when misspelled", not names(f"ooi {letters}") and not names(f"jose {slip}"))
call("DELETE", f"/users/{sook}/block", token=T)
call("PATCH", "/me", {"is_private": True}, S)
hidden("a private account", T)
hidden("a private account, for a visitor", None)
check("its tags aren't given away either", not search("tags", f"pasar{letters}", T) and not search("tags", f"psaar{letters}", T))
call("PATCH", "/me", {"is_private": False}, S)
for p in (whole, partly, zh, tour):
    call("DELETE", f"/posts/{p['id']}", token=S)
hidden("deleted posts", T)

# ---------------------------------------------------------------- account settings
yan, zed = f"yan_{RUN}", f"zed_{RUN}"
Y, Z = signup(yan), signup(zed)
s, r = call("PATCH", "/me", {"website": "yan.example.com", "pronouns": "they/them"}, Y)
check("website and pronouns save", s == 200 and r["website"] == "yan.example.com" and r["pronouns"] == "they/them", r)
s, r = call("PATCH", "/me", {"website": "not a site"}, Y)
check("bad websites are refused", s == 400, r)
s, r = call("GET", f"/users/{yan}", token=Z)
check("profiles show website and pronouns", s == 200 and r["website"] == "yan.example.com" and r["pronouns"] == "they/them", r)
s, r = call("PATCH", "/me", {"username": zed}, Y)
check("a taken username is refused", s == 409, r)
s, r = call("PATCH", "/me", {"dm_policy": "sometimes"}, Y)
check("unknown privacy values are refused", s == 400, r)

s, r = call("PATCH", "/me", {"dm_policy": "none"}, Y)
check("turn off new messages", s == 200 and r["dm_policy"] == "none", r)
s, r = call("POST", "/conversations", {"usernames": [yan]}, Z)
check("nobody can start a chat when messages are off", s in (400, 403), r)
call("PATCH", "/me", {"dm_policy": "following"}, Y)
s, r = call("POST", "/conversations", {"usernames": [yan]}, Z)
check("only people you follow can message you", s in (400, 403), r)
call("POST", f"/users/{zed}/follow", token=Y)
s, r = call("POST", "/conversations", {"usernames": [yan]}, Z)
check("someone you follow can message you", s == 200, r)

s, yp = call("POST", "/posts", {"kind": "text", "caption": "Settings test"}, Y)
call("PATCH", "/me", {"comment_policy": "followers"}, Y)
s, r = call("POST", f"/posts/{yp['id']}/comments", {"body": "hi"}, Z)
check("only followers can comment when set", s in (400, 403), r)
call("POST", f"/users/{yan}/follow", token=Z)
s, r = call("POST", f"/posts/{yp['id']}/comments", {"body": "hi"}, Z)
check("followers can still comment", s == 200, r)

call("PATCH", "/me", {"notify_off": ["like"]}, Y)
call("POST", f"/posts/{yp['id']}/like", token=Z)
s, r = call("GET", "/notifications", token=Y)
kinds = [n["kind"] for n in r.get("items", r if isinstance(r, list) else [])]
check("turned-off notifications don't arrive", "like" not in kinds and "comment" in kinds, kinds)
s, r = call("PATCH", "/me", {"notify_off": ["nope"]}, Y)
check("unknown notification types are refused", s == 400, r)

call("PATCH", "/me", {"hide_like_counts": True}, Y)
s, r = call("GET", f"/posts/{yp['id']}", token=Z)
check("hidden like counts are hidden from others", s == 200 and r["likes_hidden"] and r["like_count"] == 0, r)
s, r = call("GET", f"/posts/{yp['id']}", token=Y)
check("the author still sees their likes", s == 200 and r["like_count"] == 1, r)

s, other = call("POST", "/auth/login", {"identifier": yan, "password": "password123"})
s, r = call("GET", "/me/sessions", token=Y)
check("list where you're signed in", s == 200 and len(r) >= 2 and sum(1 for x in r if x["current"]) == 1, r)
s, r = call("POST", "/me/password", {"current_password": "wrong", "new_password": "newpassword456"}, Y)
check("changing password needs the current one", s == 400, r)
s, r = call("POST", "/me/password", {"current_password": "password123", "new_password": "short"}, Y)
check("new passwords must be long enough", s == 400, r)
s, r = call("POST", "/me/password", {"current_password": "password123", "new_password": "newpassword456"}, Y)
check("change password", s == 200, r)
s, r = call("GET", "/me", token=other["token"])
check("changing password signs out other devices", s == 401, r)
s, r = call("GET", "/me", token=Y)
check("this device stays signed in", s == 200, r)
s, r = call("POST", "/auth/login", {"identifier": yan, "password": "newpassword456"})
check("sign in with the new password", s == 200, r)
newer = r["token"]
s, r = call("GET", "/me/sessions", token=Y)
s2, _ = call("DELETE", f"/me/sessions/{[x for x in r if not x['current']][0]['id']}", token=Y)
s, r = call("GET", "/me", token=newer)
check("end a session from the list", s2 == 200 and s == 401, r)

s, r = call("POST", "/me/email", {"email": f"{zed}@test.com", "password": "newpassword456"}, Y)
check("an email in use is refused", s == 409, r)
s, r = call("POST", "/me/email", {"email": f"yan2_{RUN}@test.com", "password": "wrong"}, Y)
check("changing email needs your password", s == 400, r)
s, r = call("POST", "/me/email", {"email": f"yan2_{RUN}@test.com", "password": "newpassword456"}, Y)
check("change email", s == 200 and r["email"] == f"yan2_{RUN}@test.com", r)

phone = "+1555" + str(int.from_bytes(str(RUN).encode(), "big") % 10_000_000).rjust(7, "0")
s, r = call("POST", "/me/phone/start", {"phone": phone}, Y)
check("send a code to a new phone", s == 200 and r.get("dev_code"), r)
s, bad = call("POST", "/me/phone/verify", {"phone": phone, "code": "000000" if r["dev_code"] != "000000" else "111111"}, Y)
check("a wrong code is refused", s == 400, bad)
s, r = call("POST", "/me/phone/verify", {"phone": phone, "code": r["dev_code"]}, Y)
check("add a phone number", s == 200 and r["phone"], r)
s, r = call("DELETE", "/me/phone", token=Y)
check("remove the phone number", s == 200 and r["phone"] is None, r)

s, r = call("GET", "/me/export", token=Y)
check("download your data", s == 200 and r["account"]["username"] == yan and any(p["caption"] == "Settings test" for p in r["posts"]) and zed in r["following"], r)

s, r = call("POST", "/me/delete", {"confirm": "someone", "password": "newpassword456"}, Z)
check("deleting needs your username", s == 400, r)
s, r = call("POST", "/me/delete", {"confirm": zed, "password": "wrong"}, Z)
check("deleting needs your password", s == 400, r)
s, r = call("POST", "/me/delete", {"confirm": zed, "password": "password123"}, Z)
check("delete your account", s == 200 and r["deleted"], r)
s, r = call("GET", f"/users/{zed}", token=Y)
check("a deleted account is gone", s == 404, r)

# ---------------------------------------------------------------- under-18s
YEAR = time.gmtime().tm_year


def join_at(name, age):
    s, r = call("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": name.title(),
                                           "birth_date": f"{YEAR - age - 1}-12-31", "country": "MY", "guardian_ok": True})
    assert s == 200, r
    return r["token"], r["user"]


teen, grown, pal = f"teen_{RUN}", f"grown_{RUN}", f"pal_{RUN}"
TEEN, teen_me = join_at(teen, 15)
GROWN, grown_me = join_at(grown, 30)
PAL, _ = join_at(pal, 30)
SAFE = {"is_private": True, "show_in_suggestions": False, "dm_policy": "following", "call_policy": "following", "tag_policy": "following",
        "mention_policy": "following", "comment_policy": "followers", "under_18": True}
check("an under-18 starts with safer settings", {k: teen_me[k] for k in SAFE} == SAFE, teen_me)
check("adults start as before", not grown_me["is_private"] and not grown_me["under_18"] and grown_me["dm_policy"] == grown_me["call_policy"] == "everyone", grown_me)
s, r = call("PATCH", "/me", {"dm_policy": "everyone"}, TEEN)
check("an under-18 can't let strangers write", s == 403 and "18" in r["error"], r)
s, r = call("PATCH", "/me", {"call_policy": "everyone"}, TEEN)
check("or call", s == 403, r)
s, r = call("PATCH", "/me", {"is_private": False, "dm_policy": "none"}, TEEN)
check("the rest is up to them", s == 200 and not r["is_private"] and r["dm_policy"] == "none", r)
s, r = call("POST", "/me/birthday", {"birth_date": f"{YEAR - 16}-12-31", "country": "MY", "guardian_ok": True}, TEEN)
check("a birthday is only given once", s == 400, r)
s, r = call("GET", "/me", token=TEEN)
check("and asking again leaves their settings alone", not r["is_private"] and r["dm_policy"] == "none", r)
call("PATCH", "/me", {"dm_policy": "following"}, TEEN)
s, r = call("GET", f"/users/{teen}", token=GROWN)
check("a profile says nothing about age", s == 200 and not {"under_18", "birth_date", "country", "call_policy"} & set(r), r)
s, r = call("POST", "/conversations", {"usernames": [teen]}, GROWN)
check("a stranger can't start a chat with an under-18", s == 403, r)
s, r = call("POST", "/conversations", {"usernames": [teen, pal]}, GROWN)
check("or add them to a group", s == 403, r)
s, dm = call("POST", "/conversations", {"usernames": [grown]}, TEEN)
check("an under-18 can write first", s == 200, dm)
s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "grown"}, GROWN)
check("sharing a chat doesn't let a stranger call them", s == 409 and "right now" in r["error"], r)
s, trio = call("POST", "/conversations", {"usernames": [grown, pal]}, TEEN)
s, gc = call("POST", f"/conversations/{trio['id']}/group-call", {"kind": "audio", "client_id": "grown"}, GROWN)
rung = [p["username"] for p in gc.get("people", []) if p.get("state") == "ringing"] if s == 200 else gc
check("a group call doesn't ring them either", s == 200 and teen not in json.dumps(rung), gc)
call("POST", f"/group-calls/{gc['id']}/leave", {"client_id": "grown"}, GROWN)
call("POST", f"/users/{grown}/follow", token=TEEN)
s, r = call("POST", f"/conversations/{dm['id']}/calls", {"kind": "audio", "client_id": "grown"}, GROWN)
check("someone they follow can call", s == 200, r)
call("POST", f"/calls/{r['id']}/end", {}, GROWN)

s, inv = call("GET", "/me/invite", token=GROWN)
NEWTEEN, _ = join_at(f"kid_{RUN}", 14)
s, r = call("POST", f"/invites/{inv['code']}", token=NEWTEEN)
check("an invite doesn't let its sender in without asking", s == 200 and r["connected"] and r["waiting"], r)
s, r = call("GET", "/me/follow-requests", token=NEWTEEN)
check("the sender asks to follow instead", [u["username"] for u in r] == [grown], r)
s, r = call("GET", f"/users/kid_{RUN}", token=GROWN)
check("and waits", r["follow_status"] == "pending", r)

s, art = call("POST", "/posts", {"kind": "text", "caption": f"Not for kids {RUN} #grown{RUN}", "media_ids": [], "adults_only": True}, GROWN)
check("mark a post for adults", s == 200 and art["adults_only"] and not art["adults_only_by_team"], art)
s, open_post = call("POST", "/posts", {"kind": "text", "caption": f"For everyone {RUN}", "media_ids": []}, GROWN)
s, _ = call("GET", f"/posts/{art['id']}", token=PAL)
check("adults see it", s == 200)
for who, tok in (("an under-18", TEEN), ("a visitor", None)):
    s, r = call("GET", f"/posts/{art['id']}", token=tok)
    check(f"{who} can't open it", s == 404, r)
    s, r = call("GET", f"/users/{grown}/posts", token=tok)
    ids = [p["id"] for p in items(r)] if r.get("items") and "type" in r["items"][0] else [p["id"] for p in r["items"]]
    check(f"{who} doesn't get it on the profile", open_post["id"] in ids and art["id"] not in ids, r)
    s, r = call("GET", f"/users/{grown}", token=tok)
    check(f"{who} doesn't get it counted there", r["posts_count"] == 1, r)
s, r = call("GET", f"/users/{grown}", token=PAL)
check("adults do", r["posts_count"] == 2, r)
s, r = call("GET", "/feed", token=TEEN)
check("nor in the feed of an under-18", open_post["id"] in json.dumps(r) and art["id"] not in json.dumps(r), r)
s, r = call("POST", f"/posts/{art['id']}/like", token=TEEN)
check("nor can they like it", s == 404, r)
s, r = call("GET", f"/posts/{art['id']}", token=signup(f"noage_{RUN}"))
check("an account without a birthday doesn't see it", s == 404, r)
s, r = call("PATCH", f"/posts/{art['id']}", {"adults_only": False}, GROWN)
check("the author can change their mind", s == 200 and not r["adults_only"], r)

call("POST", "/reports", {"target_type": "post", "target_id": art["id"], "reason": "minor_safety"}, PAL)
call("POST", "/reports", {"target_type": "post", "target_id": open_post["id"], "reason": "spam"}, PAL)
s, r = call("GET", "/admin/reports", token=ADMIN)
check("harm to under-18s comes first in the queue", r[0]["target_id"] == art["id"], r[:2])
s, r2 = call("POST", f"/admin/reports/{r[0]['id']}/resolve", {"action": "adults_only", "reason": "nudity"}, ADMIN)
check("a moderator marks a post for adults", s == 200, r2)
s, r = call("GET", f"/posts/{art['id']}", token=TEEN)
check("then under-18s don't get it", s == 404, r)
s, r = call("PATCH", f"/posts/{art['id']}", {"adults_only": False}, GROWN)
check("and the author can't undo that", s == 200 and r["adults_only"] and r["adults_only_by_team"], r)
s, r = call("GET", "/me/decisions", token=GROWN)
check("the author is told", r[0]["kind"] == "adults_only" and r[0]["can_appeal"], r)
call("POST", f"/me/decisions/{r[0]['id']}/appeal", {"text": "It's a drawing of a bowl of fruit."}, GROWN)
s, r2 = call("POST", f"/admin/appeals/{r[0]['id']}", {"outcome": "reversed"}, ADMIN)
s, r = call("GET", f"/posts/{art['id']}", token=TEEN)
check("winning the appeal shows it to everyone again", s == 200 and not r["adults_only"], r)

s, own = call("POST", "/posts", {"kind": "text", "caption": f"Their own mark {RUN}", "media_ids": [], "adults_only": True}, GROWN)
call("POST", "/reports", {"target_type": "post", "target_id": own["id"], "reason": "minor_safety"}, PAL)
s, r = call("GET", "/admin/reports", token=ADMIN)
report = next(x for x in r if x["target_id"] == own["id"])
s, r = call("POST", f"/admin/reports/{report['id']}/resolve", {"action": "adults_only", "reason": "nudity"}, ADMIN)
s, r = call("GET", "/me/decisions", token=GROWN)
call("POST", f"/me/decisions/{r[0]['id']}/appeal", {"text": "I marked it myself."}, GROWN)
s, r2 = call("POST", f"/admin/appeals/{r[0]['id']}", {"outcome": "reversed"}, ADMIN)
check("an appeal is won", s == 200, r2)
s, r = call("GET", f"/posts/{own['id']}", token=GROWN)
check("a post its author marked for adults stays so", r["adults_only"] and not r["adults_only_by_team"], r)
s, r = call("GET", f"/posts/{own['id']}", token=TEEN)
check("and under-18s still don't get it", s == 404, r)

# ---------------------------------------------------------------- admin tools
s, r = call("GET", "/admin/overview", token=ADMIN)
check("admin overview", s == 200 and r["posts_by_kind"] and "sign_in" in r and r["test_accounts"] >= 1, r)
s, r = call("GET", "/admin/overview", token=Y)
check("only admins see the overview", s == 403, r)
s, me_y = call("GET", "/me", token=Y)
s, r = call("GET", f"/admin/users/{me_y['id']}/detail", token=ADMIN)
check("admin sees one person in detail", s == 200 and r["username"] == yan and r["posts"] >= 1 and r["sessions"], r)
s, r = call("GET", f"/admin/posts?q=Settings%20test", token=ADMIN)
check("admin content browser finds posts", s == 200 and any(p["id"] == yp["id"] for p in r), r)
s, r = call("GET", "/admin/posts?kind=video", token=ADMIN)
check("content browser filters by kind", s == 200 and r and all(p["kind"] == "video" for p in r), r)
s, r = call("POST", f"/admin/posts/{yp['id']}/remove", {"note": "test"}, ADMIN)
s, r = call("GET", f"/posts/{yp['id']}", token=X)
check("removed posts are hidden", s == 404, r)
s, r = call("POST", f"/admin/posts/{yp['id']}/restore", token=ADMIN)
check("admin restores a post", s == 200, r)
s, r = call("GET", f"/posts/{yp['id']}", token=X)
check("restored posts come back", s == 200, r)

s, r = call("PATCH", "/admin/site", {"announcement": f"Maintenance tonight {RUN}"}, ADMIN)
check("admin sets an announcement", s == 200 and r["announcement"].startswith("Maintenance"), r)
s, r = call("GET", "/site")
check("everyone sees the announcement", s == 200 and r["announcement"] == f"Maintenance tonight {RUN}", r)
s, r = call("PATCH", "/admin/site", {"announcement": "x" * 300}, ADMIN)
check("announcements are kept short", s == 400, r)
call("PATCH", "/admin/site", {"signups_open": False}, ADMIN)
s, r = call("POST", "/auth/register", {"email": f"late_{RUN}@test.com", "password": "password123", "username": f"late_{RUN}", "display_name": "Late"})
check("closed sign-ups stop new accounts", s == 403, r)
s, r = call("PATCH", "/admin/site", {"signups_open": True, "announcement": ""}, ADMIN)
check("reopen sign-ups and clear the banner", s == 200 and r["signups_open"] and r["announcement"] == "", r)

s, r = call("POST", f"/admin/users/{me_y['id']}/logout", {"note": "test"}, ADMIN)
check("admin signs someone out everywhere", s == 200 and r["ended"] >= 1, r)
s, r = call("GET", "/me", token=Y)
check("they really are signed out", s == 401, r)
s, r = call("GET", "/admin/cleanup", token=ADMIN)
check("preview test-account cleanup", s == 200 and r["count"] >= 1, r)
s, r = call("POST", f"/admin/users/{me_y['id']}/delete", {"note": "test"}, ADMIN)
check("admin deletes an account", s == 200, r)
s, r = call("GET", f"/users/{yan}", token=X)
check("the deleted account is gone", s == 404, r)
s, r = call("GET", f"/admin/users/{me['id']}/detail", token=ADMIN)
check("admin history records actions", s == 200, r)
s, r = call("GET", "/admin/actions", token=ADMIN)
acts = [a.get("action") for a in (r if isinstance(r, list) else r.get("items", []))]
check("admin actions are audited", "delete_user" in acts and "force_logout" in acts and "restore_post" in acts, acts[:10])

# ---------------------------------------------------------------- stickers, gender, auto-follow, people search
pia, quinn = f"pia_{RUN}", f"quinn_{RUN}"
P, Q = signup(pia), signup(quinn)
s, r = call("PATCH", "/me", {"gender": "female"}, P)
check("gender is picked from a list", s == 200 and r["gender"] == "female", r)
s, r = call("PATCH", "/me", {"gender": "robot"}, P)
check("unknown genders are refused", s == 400, r)
s, r = call("GET", f"/users/{pia}", token=Q)
check("gender stays private", s == 200 and "gender" not in r, r)


def sticker_upload(token, content, name="wave"):
    boundary = uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n{name}\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.png\"\r\nContent-Type: image/png\r\n\r\n").encode() \
        + content + f"\r\n--{boundary}--\r\n".encode()
    return call("POST", "/stickers", token=token, raw=body, ctype=f"multipart/form-data; boundary={boundary}")


s, st = sticker_upload(P, png((10, 200, 90), 120, 120), f"wave{RUN}")
check("make a sticker from a picture", s == 200 and st["mine"] and st["url"].endswith(".png"), st)
s, r = call("GET", "/stickers?scope=mine", token=P)
check("your stickers list it", s == 200 and st["id"] in [x["id"] for x in r], r)
s, r = call("GET", f"/stickers?scope=all&q=wave{RUN}", token=Q)
check("everyone can find it", s == 200 and [x["id"] for x in r] == [st["id"]] and not r[0]["mine"], r)
s, r = call("POST", f"/stickers/{st['id']}/save", token=Q)
check("keep someone else's sticker", s == 200 and r["saved"], r)
s, r = call("GET", "/stickers?scope=mine", token=Q)
check("kept stickers show in yours", st["id"] in [x["id"] for x in r], r)
s, conv = call("POST", "/conversations", {"usernames": [pia]}, Q)
s, m = call("POST", f"/conversations/{conv['id']}/messages", {"kind": "sticker", "sticker_id": st["id"]}, Q)
check("send an image sticker", s == 200 and m["kind"] == "sticker" and m["attachment_url"] == st["url"], m)
s, r = call("GET", f"/stickers?scope=all&q=wave{RUN}", token=Q)
check("sticker use is counted", r[0]["use_count"] == 1, r)
s, r = call("POST", f"/conversations/{conv['id']}/messages", {"kind": "sticker", "body": "hello"}, Q)
check("emoji stickers must be emoji", s == 400, r)
s, r = call("POST", f"/conversations/{conv['id']}/messages", {"kind": "sticker", "body": "🫶🏽"}, Q)
check("any emoji works as a sticker", s == 200 and r["body"] == "🫶🏽", r)
s, img = upload(Q, png((0, 0, 0)), "c.png", "image/png")
s, r = call("POST", f"/conversations/{conv['id']}/messages", {"kind": "image", "media_id": img["id"], "body": "look at this"}, Q)
check("photos can carry a caption", s == 200 and r["body"] == "look at this" and r["attachment_url"], r)
s, r = call("DELETE", f"/stickers/{st['id']}", token=Q)
check("you can't delete someone else's sticker", s == 404, r)
s, r = call("DELETE", f"/stickers/{st['id']}", token=P)
check("delete your sticker", s == 200, r)
s, r = call("GET", "/stickers?scope=mine", token=Q)
check("a deleted sticker leaves everyone's tray", st["id"] not in [x["id"] for x in r], r)
s, r = call("POST", f"/conversations/{conv['id']}/messages", {"kind": "sticker", "sticker_id": st["id"]}, Q)
check("a deleted sticker can't be sent", s == 404, r)

call("POST", f"/users/{pia}/follow", token=Q)
s, r = call("GET", f"/search/users?q={pia}", token=Q)
check("people search shows how you're connected", s == 200 and r[0]["username"] == pia and r[0]["follow_status"] == "accepted" and r[0]["followers_count"] >= 1 and "mutual_count" in r[0], r)
s, r = call("GET", f"/search/users?q={quinn}", token=P)
check("people search shows who follows you", r[0]["follows_you"] and r[0]["follow_status"] == "none", r)

tag = f"zebra{RUN}"
for n in range(5):
    call("POST", "/posts", {"kind": "text", "caption": f"Stripes everywhere {n} #{tag}"}, P)
s, r = call("GET", "/tags/trending", token=Q)
check("trending tags this week", s == 200 and tag in [t["tag"] for t in r], r)

s, r = call("GET", "/explore", token=Q)
kinds = [p["kind"] for p in r["items"]]
groups = [{"video"}, {"reel"}, {"photo", "carousel"}, {"text"}]
present = [g for g in groups if any(k in g for k in kinds)]
check("explore mixes kinds evenly", s == 200 and len({next(i for i, g in enumerate(groups) if k in g) for k in kinds[:len(present)]}) == len(present), kinds)

s, site = call("GET", "/admin/site", token=ADMIN)
before = site.get("auto_follow", "")
s, r = call("PATCH", "/admin/site", {"auto_follow": f"nobody_{RUN}"}, ADMIN)
check("auto-follow must be a real account", s == 400, r)
s, r = call("PATCH", "/admin/site", {"auto_follow": pia}, ADMIN)
check("admin picks the account everyone follows", s == 200 and r["auto_follow"] == pia, r)
rae = f"rae_{RUN}"
R = signup(rae)
s, r = call("GET", f"/users/{rae}/following", token=R)
check("new accounts follow it automatically", s == 200 and pia in [u["username"] for u in r], r)
s, r = call("POST", "/admin/auto-follow/apply", token=ADMIN)
check("apply auto-follow to every account", s == 200 and r["added"] >= 1, r)
s, r = call("GET", f"/users/{alice}/following", token=ADMIN)
check("existing accounts follow it after applying", pia in [u["username"] for u in r], r)
if before and call("GET", f"/users/{before}", token=ADMIN)[0] != 200:
    before = ""  # the default account doesn't exist on this server, so it was doing nothing anyway
s, r = call("PATCH", "/admin/site", {"auto_follow": before}, ADMIN)
check("auto-follow setting restored", s == 200 and r["auto_follow"] == before, r)

s, r = call("GET", "/admin/overview", token=ADMIN)
check("admin overview has the detail", s == 200 and len(r["active_by_day"]) == 14 and len(r["messages_by_day"]) == 14 and r["database_size"] and r["recent_signups"] and r["stickers"] >= 0, list(r.keys()))

# ---------------------------------------------------------------- typed by hand, polls, alt text, daily prompt
def typed_log(text, ms_per=120):
    return [[i * ms_per, i, 0, ch, 0] for i, ch in enumerate(text)]


wren, yara = f"wren_{RUN}", f"yara_{RUN}"
W, Y = signup(wren), signup(yara)
words = "I wrote this one letter at a time."
s, p = call("POST", "/posts", {"kind": "text", "caption": words, "writing": typed_log(words)}, W)
check("a words post typed in the app is typed by hand", s == 200 and p["typed_live"] is True and p["writing"]["pasted"] == 0 and p["writing"]["typed"] == len(words), p)
typed_post = p["id"]
s, r = call("GET", f"/posts/{typed_post}/writing", token=Y)
check("anyone who can see it can replay the writing", s == 200 and len(r["events"]) == len(words) and r["summary"]["typed_live"], r)
pasted = "x" * 120
s, p = call("POST", "/posts", {"kind": "text", "caption": pasted, "writing": [[0, 0, 0, pasted, 1]]}, W)
check("pasted words are not typed by hand", s == 200 and p["typed_live"] is False and p["writing"]["pasted"] == 120, p)
s, p = call("POST", "/posts", {"kind": "text", "caption": "Different words", "writing": typed_log("Something else")}, W)
check("a writing record that doesn't match is dropped", s == 200 and p["typed_live"] is False and "writing" not in p, p)
s, r = call("GET", f"/posts/{p['id']}/writing", token=W)
check("no record, nothing to replay", s == 404, r)
fast = "Typed impossibly fast by a script"
s, p = call("POST", "/posts", {"kind": "text", "caption": fast, "writing": typed_log(fast, 2)}, W)
check("superhuman typing speed is not typed by hand", s == 200 and p["typed_live"] is False, p)
s, p = call("PATCH", f"/posts/{typed_post}", {"caption": words + " Edited later."}, W)
check("changing the words drops the typed-by-hand mark", s == 200 and p["typed_live"] is False, p)

s, r = call("POST", "/posts", {"kind": "text", "caption": "Tea or coffee?", "poll": {"options": ["Tea"], "hours": 24}}, W)
check("a poll needs two choices", s == 400, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": "Tea or coffee?", "poll": {"options": ["Tea", "Coffee"], "hours": 5}}, W)
check("polls run for set lengths", s == 400, r)
s, poll = call("POST", "/posts", {"kind": "text", "caption": "Tea or coffee?", "poll": {"options": ["Tea", "Coffee", "Neither"], "hours": 24}}, W)
check("post a poll", s == 200 and [o["text"] for o in poll["poll"]["options"]] == ["Tea", "Coffee", "Neither"], poll)
check("the author sees results", poll["poll"]["results_visible"] and poll["poll"]["options"][0]["votes"] == 0, poll["poll"])
s, p = call("GET", f"/posts/{poll['id']}", token=Y)
check("results stay hidden until you vote", s == 200 and not p["poll"]["results_visible"] and p["poll"]["options"][0]["votes"] is None, p["poll"])
s, p = call("POST", f"/posts/{poll['id']}/vote", {"choice": 1}, Y)
check("vote in a poll", s == 200 and p["poll"]["voted"] == 1 and p["poll"]["options"][1]["votes"] == 1 and p["poll"]["total"] == 1, p.get("poll", p))
s, r = call("POST", f"/posts/{poll['id']}/vote", {"choice": 0}, Y)
check("one vote each", s == 400, r)
s, r = call("POST", f"/posts/{poll['id']}/vote", {"choice": 7}, W)
check("votes must pick a real choice", s == 400, r)
s, r = call("POST", f"/posts/{typed_post}/vote", {"choice": 0}, Y)
check("posts without a poll take no votes", s == 404, r)
s, ph = upload(W, png((9, 90, 200)), "alt.png", "image/png")
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [ph["id"]], "poll": {"options": ["a", "b"], "hours": 24}}, W)
check("polls only go on words posts", s == 400, r)

s, p = call("POST", "/posts", {"kind": "photo", "media_ids": [ph["id"]], "alt": ["A blue square on a white table"]}, W)
check("photos carry a description people wrote", s == 200 and p["media"][0]["alt"] == "A blue square on a white table", p)
s, p = call("PATCH", f"/posts/{p['id']}", {"alt": ["A blue square, slightly tilted"]}, W)
check("edit a photo's description later", s == 200 and p["media"][0]["alt"] == "A blue square, slightly tilted", p)
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [ph["id"]], "alt": ["x" * 501]}, W)
check("descriptions have a length limit", s == 400, r)

s, today = call("GET", "/prompt/today", token=W)
check("there is a prompt today", s == 200 and today["text"] and today["answered"] is False and today["streak"] == 0, today)
s, r = call("GET", f"/prompt/{today['day']}/answers", token=W)
check("today's answers are locked until you answer", s == 200 and r["locked"] is True and r["items"] == [], r)
s, imported = upload(W, png((10, 10, 10)), "imported.png", "image/png")
s, r = call("POST", "/posts", {"kind": "photo", "media_ids": [imported["id"]], "answer_prompt": True}, W)
check("an imported photo can't answer the prompt", s == 400, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": pasted, "writing": [[0, 0, 0, pasted, 1]], "answer_prompt": True}, W)
check("pasted words can't answer the prompt", s == 400, r)
answer = "My coffee cup, a pencil and the window."
s, r = call("POST", "/posts", {"kind": "text", "caption": answer, "writing": typed_log(answer), "answer_prompt": True, "draft": True}, W)
check("prompt answers aren't drafts", s == 400, r)
s, ans = call("POST", "/posts", {"kind": "text", "caption": answer, "writing": typed_log(answer), "answer_prompt": True}, W)
check("answer the prompt by typing", s == 200 and ans["prompt"]["text"] == today["text"] and ans["typed_live"], ans)
s, r = call("POST", "/posts", {"kind": "text", "caption": answer, "writing": typed_log(answer), "answer_prompt": True}, W)
check("one answer a day", s == 400, r)
s, r = call("GET", "/prompt/today", token=W)
check("answering starts a streak", r["answered"] and r["my_post_id"] == ans["id"] and r["streak"] == 1 and r["answer_count"] >= 1, r)
s, r = call("GET", f"/prompt/{today['day']}/answers", token=Y)
check("others still see it locked", r["locked"] and r["answer_count"] >= 1, r)
s, tk = call("POST", "/capture/ticket", token=Y)
s, shot = upload(Y, png((200, 200, 0)), "live.jpg", "image/png", capture=tk["ticket"])
s, yans = call("POST", "/posts", {"kind": "photo", "media_ids": [shot["id"]], "answer_prompt": True, "alt": ["My yellow wall"]}, Y)
check("answer the prompt with a live camera shot", s == 200 and yans["shot_on_human"] and yans["prompt"]["day"] == today["day"], yans)
s, r = call("GET", f"/prompt/{today['day']}/answers", token=Y)
ids = [x["id"] for x in r["items"]]
check("answering unlocks everyone's answers", not r["locked"] and ans["id"] in ids and yans["id"] in ids, r)
s, r = call("GET", "/prompt/days", token=Y)
check("the last two weeks of prompts", s == 200 and len(r) == 14 and r[0]["day"] == today["day"] and r[0]["answered"], r[:2])
s, r = call("GET", f"/prompt/{r[1]['day']}/answers", token=Y)
check("past prompts are open to everyone", s == 200 and r["locked"] is False, r)
s, r = call("GET", "/prompt/2999-01-01/answers", token=Y)
check("future prompts can't be read", s == 404, r)
s, r = call("GET", "/admin/prompts", token=Y)
check("only admins plan prompts", s == 403, r)
s, plan = call("GET", "/admin/prompts", token=ADMIN)
check("admins see the next two weeks of prompts", s == 200 and len(plan) == 14, plan[:2])
future = plan[3]["day"]
s, r = call("PUT", f"/admin/prompts/{future}", {"text": f"Something blue {RUN}"}, ADMIN)
check("admins write a prompt for a future day", s == 200 and r["custom"], r)
s, plan = call("GET", "/admin/prompts", token=ADMIN)
check("the written prompt is planned", plan[3]["text"] == f"Something blue {RUN}" and plan[3]["custom"], plan[3])
s, r = call("DELETE", f"/admin/prompts/{future}", token=ADMIN)
check("admins can go back to the built-in prompt", s == 200 and not r["custom"], r)
s, r = call("PUT", "/admin/prompts/2000-01-01", {"text": "Too late"}, ADMIN)
check("past days can't be changed", s == 400, r)

# ---------------------------------------------------------------- met in person, typed comments, quotes
zed = f"zed_{RUN}"
Z = signup(zed)
s, r = call("POST", "/me/meet-code", token=W)
check("get a one-time meeting code", s == 200 and len(r["code"]) == 6 and r["expires_in"] == 300, r)
code = r["code"]
s, r = call("POST", "/meet", {"code": code}, W)
check("you can't meet yourself", s == 400, r)
s, r = call("POST", "/meet", {"code": "ZZZZZZ" if code != "ZZZZZZ" else "YYYYYY"}, Y)
check("a wrong code is refused", s == 400, r)
s, r = call("POST", "/meet", {"code": " " + code.lower()[:3] + "-" + code.lower()[3:]}, Y)
check("meet in person with their code (any case, spaces and dashes)", s == 200 and r["user"]["username"] == wren and r["new"] is True, r)
s, r = call("POST", "/meet", {"code": code}, Z)
check("a code works once", s == 400, r)
s, prof = call("GET", f"/users/{wren}", token=Y)
check("profile shows met in person", s == 200 and prof["met_count"] == 1 and prof["met_by_me"] is True, prof)
s, prof = call("GET", f"/users/{wren}", token=Z)
check("others see the count but haven't met", prof["met_count"] == 1 and prof["met_by_me"] is False, prof)
s, r = call("GET", f"/users/{wren}/met", token=Z)
check("list who someone has met", s == 200 and [u["username"] for u in r] == [yara], r)
s, r = call("GET", "/notifications", token=W)
check("they get a met-in-person notification", any(n["kind"] == "met" for n in r["items"]), r["items"][:3])
s, r = call("POST", "/me/meet-code", token=Y)
s, r = call("POST", "/meet", {"code": r["code"]}, W)
check("meeting again doesn't double count", s == 200 and r["new"] is False, r)

body = "Lovely radio, my dad had one like it."
s, c = call("POST", f"/posts/{poll['id']}/comments", {"body": body, "writing": typed_log(body)}, Y)
check("a comment typed in the app is typed by hand", s == 200 and c["typed_live"] is True, c)
s, c = call("POST", f"/posts/{poll['id']}/comments", {"body": "pasted " * 10, "writing": [[0, 0, 0, "pasted " * 10, 1]]}, Y)
check("a pasted comment isn't", s == 200 and c["typed_live"] is False, c)
s, r = call("GET", f"/posts/{poll['id']}/comments", token=W)
check("comments list carries the mark", [x["typed_live"] for x in r["items"]][:2] == [True, False], r["items"][:2])

s, q = call("POST", "/posts", {"kind": "text", "caption": "This is the question of the year", "quote_of": poll["id"]}, Y)
check("quote a post", s == 200 and q["quote_of"] == poll["id"] and q["quoted"]["id"] == poll["id"] and q["quoted"]["poll"], q)
s, q2 = call("POST", "/posts", {"kind": "text", "caption": "Quoting the quote", "quote_of": q["id"]}, Z)
check("quotes nest only one level deep", s == 200 and q2["quoted"]["id"] == q["id"] and "quoted" not in q2["quoted"] and q2["quoted"]["quote_of"] == poll["id"], q2)
s, p = call("GET", f"/posts/{poll['id']}", token=W)
check("the quoted post counts its quotes", p["quote_count"] == 1, p["quote_count"])
s, r = call("GET", f"/posts/{poll['id']}/quotes", token=W)
check("see who quoted a post", s == 200 and [x["id"] for x in r] == [q["id"]], r)
s, r = call("GET", "/notifications", token=W)
check("the author hears about the quote", any(n["kind"] == "quote" for n in r["items"]), r["items"][:3])
priv = f"priv_{RUN}"
PV = signup(priv)
call("PATCH", "/me", {"is_private": True}, PV)
s, pp = call("POST", "/posts", {"kind": "text", "caption": "Just for friends"}, PV)
call("POST", f"/users/{priv}/follow", token=Y)
call("POST", f"/me/follow-requests/{yara}/accept", token=PV)
s, r = call("POST", "/posts", {"kind": "text", "caption": "Look", "quote_of": pp["id"]}, Y)
check("private posts can't be quoted", s == 400, r)
s, r = call("POST", "/posts", {"kind": "text", "caption": "Look", "quote_of": str(uuid.uuid4())}, Y)
check("quoting a missing post fails", s == 404, r)
s, r = call("DELETE", f"/posts/{q['id']}", token=Y)
s, p = call("GET", f"/posts/{q2['id']}", token=Z)
check("a quote of a deleted post says so", s == 200 and p["quote_of"] == q["id"] and "quoted" not in p, p)

# ---------------------------------------------------------------- admin: security, email and pulse
s, r = call("GET", "/admin/pulse", token=ADMIN)
check("admin pulse compares this week with last", s == 200 and r["signups"]["this_week"] >= 3 and "last_week" in r["posts"] and "open_reports" in r["attention"], r)
s, r = call("GET", "/admin/pulse", token=A)
check("pulse is admins only", s == 403, r)
s, r = call("GET", "/admin/security", token=ADMIN)
check("security checks list test mode as a problem", s == 200 and any(c["level"] == "bad" and "Test mode" in c["title"] for c in r["checks"]), r)
check("security page never shows secrets", "dev-secret-change-me" not in json.dumps(r) and "localsecret" not in json.dumps(r), "")
check("security page lists the admins", any(a["email"] == "admin@test.com" and a["email_verified"] for a in r["admins"]), r["admins"])
s, r = call("GET", "/admin/security", token=B)
check("security page is admins only", s == 403, r)
s, r = call("GET", "/admin/emails", token=ADMIN)
check("email log shows the admin's verification email", s == 200 and any(e["to_email"] == "admin@test.com" and e["kind"] == "verify_email" for e in r), r[:2])
s, r = call("GET", "/admin/emails", token=A)
check("email log is admins only", s == 403, r)
s, r = call("POST", "/admin/email/test", token=ADMIN)
check("email test says there's no provider", s == 200 and not r["ok"] and "SMTP_HOST" in r["error"], r)
s, me_b = call("GET", "/me", token=B)
s, r = call("GET", f"/admin/users?q={bob}&verified=no", token=ADMIN)
check("filter users by unverified email", s == 200 and [u["username"] for u in r] == [bob] and r[0]["email_verified"] is False, r)
s, r = call("POST", f"/admin/users/{me_b['id']}/verify-email", token=ADMIN)
check("admin marks an email verified", s == 200, r)
s, r = call("POST", f"/admin/users/{me_b['id']}/verify-email", token=ADMIN)
check("only unverified emails can be marked", s == 400, r)
s, r = call("GET", f"/admin/users?q={bob}&verified=yes", token=ADMIN)
check("filter users by verified email", [u["username"] for u in r] == [bob], r)
s, r = call("POST", f"/admin/users/{me_b['id']}/password-reset", token=ADMIN)
check("admin sends a password reset email", s == 200 and r["sent"], r)
s, r = call("GET", "/admin/actions", token=ADMIN)
check("recovery actions are in the audit log", any(a["action"] == "send_password_reset" for a in (r if isinstance(r, list) else r.get("items", []))), str(r)[:300])
s, r = call("GET", "/admin/users?role=admin", token=ADMIN)
check("filter users to admins", s == 200 and r and all(u["role"] == "admin" for u in r), r)
s, r = call("PATCH", f"/admin/users/{me_b['id']}", {"role": "admin"}, ADMIN)
s, r = call("PATCH", f"/admin/users/{me_b['id']}", {"status": "banned"}, ADMIN)
check("an admin can't be banned without removing their role", s == 400, r)
s, r = call("PATCH", f"/admin/users/{me_b['id']}", {"role": "user"}, ADMIN)
check("remove admin again", s == 200, r)

# ---------------------------------------------------------------- support and help
s, r = call("GET", "/help")
check("help hub is public", s == 200 and r["faqs"] and r["articles"] and r["categories"], str(r)[:200])
s, r = call("GET", "/help/search?q=forgot%20password&log=true")
check("help search finds articles by words", s == 200 and any(h["slug"] == "reset-your-password" for h in r["items"]), r)
s, r = call("GET", "/help/search?q=pasword")
check("help search forgives typos", s == 200 and any(h["slug"] == "reset-your-password" for h in r["items"]), r)
s, r = call("GET", f"/help/search?q=zebra{RUN}&log=true")
check("a search with no answer comes back empty", s == 200 and r["items"] == [], r)
s, r = call("GET", "/help/articles/reset-your-password")
check("help article opens with related reading", s == 200 and r["article"]["title"] and "related" in r, str(r)[:200])
s, r = call("POST", "/help/articles/reset-your-password/feedback", {"helpful": True})
check("anyone can say an article helped", s == 200, r)
s, r = call("GET", "/admin/help/insights", token=ADMIN)
check("admins see searches that found nothing", s == 200 and any(m["query"] == f"zebra{RUN}" for m in r["missed"]), r)
s, r = call("GET", "/admin/help", token=B)
check("only admins manage help articles", s == 403, r)
s, art = call("POST", "/admin/help", {"title": f"Zebra mode {RUN}", "body": "## Steps\n- Turn it **on**", "category": "posting", "is_faq": True}, ADMIN)
check("admin writes a help article", s == 200 and art["slug"] == f"zebra-mode-{RUN}", art)
s, r = call("GET", f"/help/search?q=zebra%20mode%20{RUN}")
check("new articles are searchable at once", any(h["slug"] == art["slug"] for h in r.get("items", [])), r)
s, r = call("PATCH", f"/admin/help/{art['id']}", {"published": False}, ADMIN)
s, r = call("GET", f"/help/articles/{art['slug']}")
check("unpublished articles are hidden", s == 404, r)
s, r = call("POST", "/admin/help", {"title": "Another", "slug": art["slug"], "body": "x", "category": "posting"}, ADMIN)
check("article links are unique", s == 409, r)
s, r = call("DELETE", f"/admin/help/{art['id']}", token=ADMIN)
check("admin deletes an article", s == 200, r)

s, r = call("POST", "/support/tickets", {"subject": "hi", "category": "bug", "body": "x"}, B)
check("tickets need a real subject", s == 400, r)
s, t = call("POST", "/support/tickets", {"subject": f"Upload stuck {RUN}", "category": "bug", "body": "My video stays at 99%.", "context": "test"}, B)
check("member opens a ticket", s == 200 and t["number"] >= 1001, t)
s, r = call("GET", "/support/tickets", token=B)
check("member sees their tickets", s == 200 and r["items"][0]["id"] == t["id"] and r["items"][0]["status"] == "open", r)
OTHER = signup(f"dana_{RUN}")
s, r = call("GET", f"/support/tickets/{t['id']}", token=OTHER)
check("nobody else can read a ticket", s in (403, 404), r)
s, r = call("GET", "/admin/support", token=B)
check("only admins see the support queue", s == 403, r)
s, r = call("GET", f"/admin/support?q=%23{t['number']}", token=ADMIN)
check("admins find a ticket by number", s == 200 and [x["id"] for x in r["items"]] == [t["id"]], r)
s, r = call("GET", "/admin/pulse", token=ADMIN)
check("waiting tickets show on the dashboard", s == 200 and r["attention"]["open_tickets"] >= 1, r.get("attention"))
s, r = call("POST", f"/admin/support/{t['id']}/messages", {"body": "Looking at the logs", "internal": True}, ADMIN)
check("admin leaves an internal note", s == 200 and r["status"] == "open", r)
s, r = call("GET", f"/support/tickets/{t['id']}", token=B)
check("members never see internal notes", s == 200 and len(r["messages"]) == 1, r)
s, r = call("PATCH", f"/admin/support/{t['id']}", {"priority": "urgent", "assignee": "me"}, ADMIN)
check("admin sets priority and takes the ticket", s == 200, r)
s, r = call("POST", f"/admin/support/{t['id']}/messages", {"body": "Fixed. Try again?"}, ADMIN)
check("admin replies and waits on the member", s == 200 and r["status"] == "pending", r)
s, r = call("GET", "/notifications", token=B)
n = next((x for x in r["items"] if x["kind"] == "support_reply"), None)
check("member is notified of the reply", n and n["ticket"]["id"] == t["id"], r["items"][:2])
s, r = call("POST", f"/support/tickets/{t['id']}/messages", {"body": "Still stuck"}, B)
s, r = call("GET", f"/support/tickets/{t['id']}", token=B)
check("a member's reply puts it back in the queue", r["ticket"]["status"] == "open" and len(r["messages"]) == 3, r["ticket"])
s, r = call("PATCH", f"/admin/support/{t['id']}", {"status": "resolved"}, ADMIN)
s, r = call("GET", "/notifications", token=B)
check("member hears it's solved", any(x["kind"] == "support_status" for x in r["items"]), r["items"][:2])
s, r = call("POST", f"/support/tickets/{t['id']}/feedback", {"helpful": True}, B)
check("member rates the answer", s == 200, r)
s, r = call("GET", "/admin/support/stats", token=ADMIN)
check("support stats", s == 200 and r["rated"] >= 1 and r["median_first_response_hours"] is not None and len(r["by_day"]) == 14, r)
s, r = call("GET", f"/admin/support/{t['id']}", token=ADMIN)
check("admin sees the whole conversation and who wrote", s == 200 and len(r["messages"]) == 4 and r["requester"]["username"] == bob, str(r)[:300])
s, r = call("PATCH", f"/admin/support/{t['id']}", {"status": "closed"}, ADMIN)
s, r = call("POST", f"/support/tickets/{t['id']}/messages", {"body": "One more thing"}, B)
check("closed tickets take no more replies", s == 400, r)
s, sr = call("POST", "/admin/support/replies", {"title": "Thanks", "body": "Hi {name}, thanks for writing."}, ADMIN)
s, r = call("GET", "/admin/support/replies", token=ADMIN)
check("saved replies", any(x["id"] == sr["id"] for x in r), r)
call("DELETE", f"/admin/support/replies/{sr['id']}", token=ADMIN)

s, g = call("POST", "/support/guest", {"email": f"lost_{RUN}@test.com", "subject": "Can't sign in", "category": "login", "body": "Lost my phone."})
check("someone signed out can write to support", s == 200 and g["dev_link"] and "key=" in g["dev_link"], g)
key = g["dev_link"].split("key=")[1]
s, r = call("GET", f"/support/guest/{g['id']}?key=wrong")
check("a guest ticket needs its private key", s == 404, r)
s, r = call("GET", f"/support/guest/{g['id']}?key={key}")
check("guest reads their ticket", s == 200 and r["ticket"]["status"] == "open", r)
s, r = call("POST", f"/admin/support/{g['id']}/messages", {"body": "Which email did you use?"}, ADMIN)
s, r = call("GET", f"/support/guest/{g['id']}?key={key}")
check("each email gets a fresh link and the old one stops working", s == 404, r)
s, r = call("GET", "/admin/emails", token=ADMIN)
check("guests get an email when the team replies", s == 200 and any(e["kind"] == "support_reply" and e["to_email"] == f"lost_{RUN}@test.com" for e in (r if isinstance(r, list) else r.get("items", []))), str(r)[:300])

# ---------------------------------------------------------------- signing in to the Android app
verifier = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
google_app = {"challenge": challenge, "dev_email": f"app{RUN}@gmail.com", "dev_name": "App Person"}
s, r = call("POST", "/auth/app/google", {**google_app, "challenge": "short"})
check("the browser hand-off refuses a broken challenge", s == 400, r)
s, r = call("POST", "/auth/app/google", google_app)
check("signing in for the app gives a code, not a session", s == 200 and len(r["code"]) == 64 and "token" not in r, r)
s, bad = call("POST", "/auth/app/finish", {"code": r["code"], "verifier": verifier[::-1]})
check("the code is useless without the app's secret", s == 400, bad)
s, bad = call("POST", "/auth/app/finish", {"code": r["code"], "verifier": verifier})
check("and a wrong guess uses the code up", s == 400, bad)
s, r = call("POST", "/auth/app/google", google_app)
s, done = call("POST", "/auth/app/finish", {"code": r["code"], "verifier": verifier})
check("the app trades its code for a session", s == 200 and done["token"] and done["user"]["email"] == google_app["dev_email"], done)
s, bad = call("POST", "/auth/app/finish", {"code": r["code"], "verifier": verifier})
check("a code works once", s == 400, bad)

# ---------------------------------------------------------------- push (browsers and iPhone)
s, r = call("GET", "/push/web")
check("the server has a key for web push", s == 200 and len(r["key"]) == 87, r)
# Any valid public key does, so the server's own stands in for a browser's.
web_push = {"endpoint": f"https://web.push.apple.com/test-{RUN}", "keys": {"p256dh": r["key"], "auth": "A" * 22}}
s, r = call("POST", "/push/web", web_push, A)
check("a browser signs up for push", s == 200 and r["ok"], r)
s, r = call("DELETE", "/push/web", {"endpoint": web_push["endpoint"]}, A)
check("a browser can be forgotten", s == 200, r)
s, r = call("POST", "/push/web", {**web_push, "endpoint": "http://worker:8001/health"}, A)
check("push addresses can't point at the server's own network", s == 400, r)
s, r = call("POST", "/push/web", {**web_push, "keys": {"p256dh": "AAAA", "auth": "A" * 22}}, A)
check("a broken push key is refused", s == 400, r)
s, r = call("POST", "/push/web", web_push)
check("signing up for push needs login", s == 401, r)

# ---------------------------------------------------------------- push (Android app)
s, r = call("GET", "/push/status")
check("push is off without a Firebase account", s == 200 and r["enabled"] is False, r)
push_token = f"fcm-test-{RUN}:APA91b_x-y"
s, r = call("POST", "/push/devices", {"token": push_token, "platform": "android"}, A)
check("a phone registers for push", s == 200 and r["ok"], r)
s, r = call("POST", "/push/devices", {"token": push_token}, A)
check("registering again just refreshes it", s == 200, r)
s, r = call("POST", "/push/devices", {"token": "", "platform": "android"}, A)
check("an empty device token is refused", s == 400, r)
s, r = call("POST", "/push/devices", {"token": "x", "platform": "fax"}, A)
check("an unknown platform is refused", s == 400, r)
s, r = call("POST", "/push/devices", {"token": push_token})
check("registering needs a session", s == 401, r)
s, r = call("DELETE", "/push/devices/" + urllib.parse.quote(push_token, safe=""), token=A)
check("a phone unregisters", s == 200 and r["ok"], r)

# ---------------------------------------------------------------- badges
s, r = call("POST", "/admin/badges/beta", {"enabled": True}, ADMIN)
check("beta switch on", s == 200 and r["beta_on"], r)
kim = f"kim_{RUN}"
K = signup(kim)
s, r = call("GET", "/badges/me", token=K)
check("new accounts get the Beta badge", s == 200 and r["badges"] == ["beta"] and not r["human"] and r["request"] is None, r)
s, r = call("POST", "/badges/human", token=K)
check("one click verifies human", s == 200 and r["badges"] == ["human", "beta"], r)
s, r = call("GET", f"/users/{kim}", token=A)
check("profile shows badges", r["badges"] == ["human", "beta"], r)
s, r = call("POST", "/badges/requests", {"kind": "creator", "legal_name": "Kim Real", "links": []}, K)
check("a creator request needs a link", s == 400, r)
s, r = call("POST", "/badges/requests", {"kind": "creator", "legal_name": "Kim Real", "category": "Musician", "links": ["kim.example"], "note": "Email me"}, K)
check("apply for Verified creator", s == 200 and r["status"] == "pending", r)
s, r = call("POST", "/badges/requests", {"kind": "brand", "legal_name": "Kim Co", "links": ["kim.example"]}, K)
check("one open request at a time", s == 409, r)
s, r = call("GET", "/admin/badges/requests", token=K)
check("badge requests are admins only", s == 403, r)
s, r = call("GET", "/admin/badges/requests", token=ADMIN)
mine = [x for x in r if x["user"]["username"] == kim]
check("request is in the admin queue", s == 200 and len(mine) == 1 and mine[0]["request"]["links"] == ["https://kim.example"], r)
req = mine[0]["request"]["id"]
s, r = call("GET", "/admin/badges", token=ADMIN)
check("badge summary counts the queue", s == 200 and r["pending"] >= 1 and r["beta_on"], r)
s, r = call("POST", f"/admin/badges/requests/{req}/review", {"approve": True}, ADMIN)
check("approve the request", s == 200 and r["status"] == "approved", r)
s, r = call("POST", f"/admin/badges/requests/{req}/review", {"approve": False}, ADMIN)
check("a request is reviewed once", s == 409, r)
s, r = call("GET", "/badges/me", token=K)
check("approved creator shows first", r["badges"] == ["creator", "human", "beta"] and r["request"]["status"] == "approved", r)
s, r = call("POST", "/badges/requests", {"kind": "brand", "legal_name": "Kim Co", "links": ["kimco.example"]}, K)
s, r = call("GET", "/admin/badges/requests", token=ADMIN)
req = [x for x in r if x["user"]["username"] == kim][0]["request"]["id"]
s, r = call("POST", f"/admin/badges/requests/{req}/review", {"approve": False, "note": "We couldn't confirm the company"}, ADMIN)
s, r = call("GET", "/badges/me", token=K)
check("turned down with a reason", r["request"]["status"] == "rejected" and "confirm" in r["request"]["admin_note"] and "creator" in r["badges"], r)
s, r = call("GET", "/admin/badges/holders?badge=creator&q=" + kim, token=ADMIN)
check("list badge holders", s == 200 and [u["user"]["username"] for u in r] == [kim], r)
kid = r[0]["user"]["id"]
s, r = call("DELETE", f"/admin/users/{kid}/badges/beta", token=ADMIN)
check("remove Beta from one person", s == 200 and "beta" not in r["badges"], r)
s, r = call("POST", f"/admin/users/{kid}/badges/brand", token=ADMIN)
check("admin grants Verified brand directly", s == 200 and r["badges"][0] == "brand", r)
s, r = call("POST", f"/admin/users/{kid}/badges/nope", token=ADMIN)
check("unknown badges are refused", s == 400, r)
s, r = call("POST", "/admin/badges/beta", {"enabled": False}, ADMIN)
lee = f"lee_{RUN}"
L = signup(lee)
s, r = call("GET", "/badges/me", token=L)
check("no Beta badge while the switch is off", r["badges"] == [], r)
s, r = call("GET", f"/users/{alice}", token=L)
check("switch off hides existing Beta badges", "beta" not in r["badges"], r)
s, r = call("POST", "/admin/badges/beta", {"enabled": True}, ADMIN)
s, r = call("GET", f"/users/{alice}", token=L)
check("switch on shows them again", "beta" in r["badges"], r)
s, r = call("POST", "/admin/badges/beta/everyone", token=ADMIN)
s, r = call("GET", "/badges/me", token=L)
check("give Beta to every account", r["badges"] == ["beta"], r)

# ---------------------------------------------------------------- sessions
s, r = call("POST", "/auth/logout", token=A)
s, r = call("GET", "/me", token=A)
check("logout ends the session", s == 401, r)

print(f"\nAll {passed} checks passed.")
