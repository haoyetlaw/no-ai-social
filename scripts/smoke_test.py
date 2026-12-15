"""End-to-end check of step 1 against a running stack.

Usage: python scripts/smoke_test.py [base_url] [media_base_url]
Defaults to http://localhost:8080 (the Docker stack) for both.
Uses only the Python standard library.
"""
import io
import json
import random
import sys
import urllib.error
import urllib.request
import uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8080").rstrip("/")
MEDIA = (sys.argv[2] if len(sys.argv) > 2 else BASE).rstrip("/")
RUN = uuid.uuid4().hex[:6]
passed = 0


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
    req = urllib.request.Request(f"{BASE}/api{path}", data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def check(name, cond, detail=""):
    global passed
    if not cond:
        print(f"FAIL  {name} {detail}")
        sys.exit(1)
    passed += 1
    print(f"ok    {name}")


def tiny_png():
    # A 2x1 PNG built by hand so the test needs no image library.
    import struct, zlib
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    raw = b"\x00\xff\x00\x00\x00\x00\xff"
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def multipart(field, filename, content, mime):
    boundary = uuid.uuid4().hex
    body = io.BytesIO()
    body.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\n"
               f"Content-Type: {mime}\r\n\r\n".encode())
    body.write(content)
    body.write(f"\r\n--{boundary}--\r\n".encode())
    return body.getvalue(), f"multipart/form-data; boundary={boundary}"


s, r = call("GET", "/health")
check("api is up", s == 200 and r.get("ok"))

# Email sign-up and login
alice = f"alice_{RUN}"
s, r = call("POST", "/auth/register", {"email": f"{alice}@test.com", "password": "password123", "username": alice, "display_name": "Alice"})
check("email sign-up", s == 200 and r["user"]["username"] == alice, r)
alice_tok = r["token"]
s, r = call("POST", "/auth/register", {"email": f"x{RUN}@test.com", "password": "password123", "username": alice})
check("duplicate username is refused", s == 409, r)
s, r = call("POST", "/auth/register", {"email": f"y{RUN}@test.com", "password": "password123", "username": "settings"})
check("reserved username is refused", s == 400, r)
s, r = call("POST", "/auth/login", {"identifier": f"{alice}@test.com", "password": "wrong-password"})
check("wrong password is refused", s == 400, r)
s, r = call("POST", "/auth/login", {"identifier": alice.upper(), "password": "password123"})
check("login by username, any case", s == 200 and r["token"], r)

# Phone sign-up with a test code
phone = f"+6012{random.randint(1000000, 9999999)}"
s, r = call("POST", "/auth/phone/start", {"phone": phone})
check("phone code sent", s == 200 and len(r["dev_code"]) == 6, r)
code = r["dev_code"]
s, r = call("POST", "/auth/phone/start", {"phone": phone})
check("phone codes are rate limited", s == 429, r)
s, r = call("POST", "/auth/phone/verify", {"phone": phone, "code": "000000" if code != "000000" else "111111"})
check("wrong phone code is refused", s == 400, r)
s, r = call("POST", "/auth/phone/verify", {"phone": phone, "code": code})
check("new phone number asks for a username", s == 200 and r.get("needs_profile"), r)
bob = f"bob_{RUN}"
s, r = call("POST", "/auth/phone/verify", {"phone": phone, "code": code, "username": bob, "display_name": "Bob"})
check("phone sign-up", s == 200 and r["is_new"] and r["user"]["phone"] == phone, r)
bob_tok = r["token"]

# Google (test mode) sign-up; admin email becomes admin
s, r = call("POST", "/auth/google", {"dev_email": f"carol.{RUN}@gmail.com", "dev_name": "Carol"})
check("google sign-up (test mode)", s == 200 and r["is_new"] and r["user"]["google_linked"], r)
carol = r["user"]["username"]
carol_tok = r["token"]
s, r = call("POST", "/auth/google", {"dev_email": f"carol.{RUN}@gmail.com"})
check("google login returns the same account", s == 200 and not r["is_new"] and r["user"]["username"] == carol, r)
# Email verification (test mode: no email provider, so the API hands back the link)
s, me = call("GET", "/me", token=alice_tok)
check("new email accounts start unverified", s == 200 and me["email_verified"] is False, me)
s, r = call("POST", "/auth/email/verify/send", token=alice_tok)
check("resend verification email", s == 200 and r["sent"] and "/verify-email?token=" in (r["dev_link"] or ""), r)
first_link = r["dev_link"]
s, r = call("POST", "/auth/email/verify/send", token=alice_tok)
verify_token = r["dev_link"].split("token=")[1]
s, r = call("POST", "/auth/email/verify", {"token": first_link.split("token=")[1]})
check("an older verification link stops working once a new one is sent", s == 400, r)
s, r = call("POST", "/auth/email/verify", {"token": "0" * 64})
check("a made-up verification token is refused", s == 400, r)
s, r = call("POST", "/auth/email/verify", {"token": verify_token})
check("verification link confirms the email", s == 200 and r["verified"], r)
s, r = call("POST", "/auth/email/verify", {"token": verify_token})
check("verification links work once", s == 400, r)
s, me = call("GET", "/me", token=alice_tok)
check("account shows the email as verified", me["email_verified"] is True, me)

s, r = call("POST", "/auth/google", {"dev_email": f"{alice}@test.com"})
check("google links to an existing verified email account", s == 200 and r["user"]["username"] == alice and r["user"]["google_linked"], r)
s, r = call("GET", "/me", token=alice_tok)
check("linking google to a verified account keeps its sessions", s == 200 and r["has_password"], r)

# Account pre-hijack: someone signs up with another person's email and waits for them to use Google.
victim = f"victim.{RUN}@gmail.com"
s, r = call("POST", "/auth/register", {"email": victim, "password": "attacker-pass", "username": f"squat_{RUN}"})
squat_tok = r["token"]
s, r = call("POST", "/auth/google", {"dev_email": victim, "dev_name": "Real Owner"})
check("google claims an unverified account with its email", s == 200 and r["user"]["email_verified"] and not r["user"]["has_password"], r)
s, r = call("GET", "/me", token=squat_tok)
check("the squatter's session is signed out", s == 401, r)
s, r = call("POST", "/auth/login", {"identifier": victim, "password": "attacker-pass"})
check("the squatter's password no longer works", s == 400, r)

# ADMIN_EMAILS only count once the address is verified
s, r = call("POST", "/auth/register", {"email": "admin@test.com", "password": "password123", "username": f"fakeadmin_{RUN}"})
if s == 200:
    check("an unverified admin email doesn't get admin", r["user"]["role"] == "user", r)
    fake_tok = r["token"]
    s, r = call("GET", "/admin/stats", token=fake_tok)
    check("so the admin dashboard stays closed", s == 403, r)
    s, r = call("POST", "/me/delete", {"confirm": f"fakeadmin_{RUN}", "password": "password123"}, fake_tok)
    check("and it can be deleted so the real admin can sign up", s == 200, r)

# Password reset
s, r = call("POST", "/auth/password/forgot", {"email": f"nobody.{RUN}@test.com"})
check("forgot password answers the same for unknown emails", s == 200 and r["sent"] and r["dev_link"] is None, r)
s, r = call("POST", "/auth/password/forgot", {"email": f"{alice}@test.com"})
check("forgot password sends a reset link", s == 200 and "/reset-password?token=" in (r["dev_link"] or ""), r)
reset_token = r["dev_link"].split("token=")[1]
s, r = call("POST", "/auth/password/reset", {"token": reset_token, "new_password": "short"})
check("reset refuses a short password", s == 400, r)
s, r = call("POST", "/auth/password/reset", {"token": reset_token, "new_password": "brand-new-pass"})
check("reset sets the new password and signs in", s == 200 and r["token"] and r["user"]["username"] == alice, r)
s, r = call("GET", "/me", token=alice_tok)
check("reset signs out every other device", s == 401, r)
s, r = call("POST", "/auth/password/reset", {"token": reset_token, "new_password": "another-pass1"})
check("reset links work once", s == 400, r)
s, r = call("POST", "/auth/login", {"identifier": alice, "password": "brand-new-pass"})
check("log in with the new password", s == 200, r)
alice_tok = r["token"]

# Profile editing and avatar
s, r = call("PATCH", "/me", {"bio": "Hello from a human", "display_name": "Alice A."}, alice_tok)
check("edit profile", s == 200 and r["bio"] == "Hello from a human", r)
s, r = call("PATCH", "/me", {"bio": "x" * 151}, alice_tok)
check("bio over 150 characters is refused", s == 400, r)
body, ctype = multipart("file", "me.png", tiny_png(), "image/png")
s, r = call("POST", "/me/avatar", token=alice_tok, raw=body, ctype=ctype)
check("upload profile picture", s == 200 and r["avatar_url"].startswith("/media/avatars/"), r)
with urllib.request.urlopen(MEDIA + r["avatar_url"]) as img:
    check("profile picture is served as a JPEG", img.status == 200 and img.read(3) == b"\xff\xd8\xff")
body, ctype = multipart("file", "fake.png", b"not an image", "image/png")
s, r = call("POST", "/me/avatar", token=alice_tok, raw=body, ctype=ctype)
check("non-image upload is refused", s == 400, r)

# Private account and follow requests
s, r = call("PATCH", "/me", {"is_private": True}, alice_tok)
check("make account private", s == 200 and r["is_private"], r)
s, r = call("GET", f"/users/{alice}", token=bob_tok)
check("private profile is hidden from strangers", s == 200 and not r["can_view"], r)
s, r = call("GET", f"/users/{alice}/followers", token=bob_tok)
check("private follower list is hidden", s == 403, r)
s, r = call("POST", f"/users/{alice}/follow", token=bob_tok)
check("following a private account sends a request", r.get("follow_status") == "pending", r)
s, r = call("GET", "/me/follow-requests", token=alice_tok)
check("request shows up for the owner", [u["username"] for u in r] == [bob], r)
s, r = call("POST", f"/me/follow-requests/{bob}/accept", token=alice_tok)
check("accept request", s == 200, r)
s, r = call("GET", f"/users/{alice}", token=bob_tok)
check("accepted follower can view", r["can_view"] and r["follow_status"] == "accepted" and r["followers_count"] == 1, r)
s, r = call("POST", f"/users/{alice}/follow", token=carol_tok)
check("second request is pending", r.get("follow_status") == "pending", r)
s, r = call("PATCH", "/me", {"is_private": False}, alice_tok)
s, r = call("GET", f"/users/{alice}", token=carol_tok)
check("going public approves waiting requests", r["follow_status"] == "accepted" and r["followers_count"] == 2, r)

# Public follow, lists, unfollow, remove follower
s, r = call("POST", f"/users/{bob}/follow", token=alice_tok)
check("follow a public account", r.get("follow_status") == "accepted", r)
s, r = call("GET", f"/users/{alice}", token=bob_tok)
check("follows_you is shown", r["follows_you"], r)
s, r = call("GET", f"/users/{alice}/followers")
check("followers list", sorted(u["username"] for u in r) == sorted([bob, carol]), r)
s, r = call("POST", f"/users/{alice}/follow", token=alice_tok)
check("can't follow yourself", s == 400, r)
s, r = call("DELETE", f"/users/{carol}/follower", token=alice_tok)
s, r = call("GET", f"/users/{alice}/followers")
check("remove a follower", [u["username"] for u in r] == [bob], r)
s, r = call("DELETE", f"/users/{alice}/follow", token=bob_tok)
check("unfollow", r.get("follow_status") == "none", r)

# Search
s, r = call("GET", f"/search/users?q=alice_{RUN}")
check("search by username", r and r[0]["username"] == alice, r)
s, r = call("GET", "/search/users?q=%25")
check("search treats % literally", isinstance(r, list), r)

# Auth required
s, r = call("GET", "/me")
check("me needs a login", s == 401, r)
s, r = call("GET", "/me", token="garbage")
check("bad token is refused", s == 401, r)

print(f"\nAll {passed} checks passed.")
