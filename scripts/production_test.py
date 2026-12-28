"""Tests the public-server setup for real: HTTPS, closed test sign-ins, visitors' addresses, and a
backup that survives losing everything, both from this server's copy and from the off-site one.

Usage, in a fresh copy of the project with nothing running (it DELETES this stack's data):
    DOMAIN=localhost ADMIN_EMAILS=admin@test.com TURN_EXTERNAL_IP=127.0.0.1 scripts/setup-server.sh --yes
    python scripts/production_test.py --delete-everything

Uses only the standard library. The off-site storage is a throwaway container.
"""

import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://localhost"
RUN = uuid.uuid4().hex[:6]
INSECURE = ssl.create_default_context()  # Caddy makes its own certificate for localhost
INSECURE.check_hostname = False
INSECURE.verify_mode = ssl.CERT_NONE


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=INSECURE), NoRedirect)


def http(method, url, body=None, headers=None):
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with opener.open(req, timeout=60) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def api(method, path, body=None, token=None, headers=None):
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    if isinstance(body, dict):
        body, h["Content-Type"] = json.dumps(body).encode(), "application/json"
    status, _, data = http(method, f"{BASE}/api{path}", body, h)
    try:
        return status, json.loads(data)
    except ValueError:
        return status, data


def sh(*cmd, ok=True):
    r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=300)
    if ok and r.returncode:
        sys.exit(f"FAIL  {' '.join(cmd)}\n{r.stdout[-3000:]}\n{r.stderr[-3000:]}")
    return r


def compose(*cmd, ok=True):
    return sh("docker", "compose", *cmd, ok=ok)


def sql(query, db="social"):
    return compose("exec", "-T", "db", "psql", "-U", "social", "-d", db, "-tAc", query).stdout.strip()


def check(name, cond, detail=""):
    if not cond:
        sys.exit(f"FAIL  {name}: {str(detail)[:1500]}")
    print(f"ok    {name}", flush=True)


def set_env(**values):
    f = ROOT / ".env"
    text = f.read_text()
    for k, v in values.items():
        text = re.sub(rf"(?m)^{k}=.*$", f"{k}={v}", text)
    f.write_text(text)


def upload(token, data):
    b = "xxBOUNDARYxx"
    raw = f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="v.webm"\r\nContent-Type: audio/webm\r\n\r\n'.encode()
    s, r = api("POST", "/media", raw + data + f"\r\n--{b}--\r\n".encode(), token, {"Content-Type": f"multipart/form-data; boundary={b}"})
    check("a file can be uploaded over https", s == 200, r)
    for _ in range(60):
        s, r = api("GET", f"/media/{r['id']}", token=token)
        if r.get("status") == "ready":
            return r
        time.sleep(0.5)
    sys.exit(f"FAIL  the upload was never ready: {r}")


def wait_healthy():
    for _ in range(60):
        try:
            if api("GET", "/health")[0] == 200:
                return
        except OSError:
            pass
        time.sleep(1)
    sys.exit("FAIL  the site didn't come back")


def fetch_audio(token, media_id):
    """The file as a visitor gets it, from the address the API hands out now."""
    s, r = api("GET", f"/media/{media_id}", token=token)
    if s != 200:
        return s, "", b""
    status, headers, data = http("GET", BASE + r["url"])
    return status, headers.get("Content-Type"), data


def refuses_unsafe_settings():
    r = compose("run", "--rm", "--no-deps", "-T", "-e", "DEV_MODE=true", "-e", "PUBLIC_URL=https://human.example", "api", ok=False)
    check("the API won't start in test mode on a public address", r.returncode and "DEV_MODE must be false" in r.stdout + r.stderr, r)
    weak = {"JWT_SECRET": "dev-secret-change-me", "TURN_SECRET": "dev-turn-secret-change-me", "PUBLIC_URL": "http://human.example", "DATABASE_URL": "postgres://social:social@db/social"}
    r = compose("run", "--rm", "--no-deps", "-T", *[x for k, v in weak.items() for x in ("-e", f"{k}={v}")], "api", ok=False)
    out = r.stdout + r.stderr
    check("or with sample secrets, and names each one", r.returncode and all(k in out for k in ("JWT_SECRET", "TURN_SECRET", "PUBLIC_URL", "POSTGRES_PASSWORD")), out)
    r = compose("run", "--rm", "--no-deps", "-T", "-e", "S3_ACCESS_KEY=localkey", "worker", ok=False)
    check("the worker won't start with the sample storage keys", r.returncode and "S3_ACCESS_KEY" in r.stdout + r.stderr, r)
    secret = re.search(r"(?m)^JWT_SECRET=(.*)$", (ROOT / ".env").read_text())[1]
    set_env(JWT_SECRET="")
    r = compose("config", ok=False)
    set_env(JWT_SECRET=secret)
    check("a missing secret stops everything", r.returncode and "JWT_SECRET" in r.stderr, r)


def https_and_doors():
    s, h, _ = http("GET", f"{BASE}/")
    check("the site is on https, for good", s == 200 and "max-age=31536000" in (h.get("Strict-Transport-Security") or ""), dict(h))
    s, h, _ = http("GET", "http://localhost/x")
    check("http leads to https", s in (301, 308) and h["Location"].startswith("https://"), (s, h.get("Location")))
    s, r = api("GET", "/auth/config")
    check("test sign-ins are off", not r["google_enabled"] and not r["phone_enabled"] and not r["email_dev_mode"], r)
    s, r = api("POST", "/auth/google", {"credential": "x", "dev_email": "a@b.co", "dev_name": "A"})
    check("nobody gets in through the simulated Google button", s >= 400, r)
    conf = json.loads(compose("config", "--format", "json").stdout)["services"]
    outside = {n for n, c in conf.items() for p in c.get("ports", []) if p.get("host_ip") != "127.0.0.1"}
    check("only the call server and Caddy face the internet", outside == {"turn"}, outside)


def minimum_age():
    def join(**extra):
        name = f"young_{RUN}"
        return api("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": "Young", **extra})

    year = time.gmtime().tm_year
    s, r = join()
    check("signing up needs a birthday", s == 400 and "birthday" in str(r), r)
    s, r = join(birth_date=f"{year - 12}-01-01", country="MY")
    check("under-13s can't sign up", s == 403 and "at least 13" in str(r), r)
    s, r = join(birth_date=f"{year - 15}-01-01", country="AU", guardian_ok=True)
    check("some countries ask for more", s == 403 and "at least 16" in str(r), r)
    s, r = join(birth_date="1990-01-01")
    check("signing up needs a country", s == 400 and "country" in str(r), r)
    s, r = join(birth_date=f"{year - 15}-01-01", country="MY")
    check("under-18s need a parent or guardian to agree", s == 400 and "guardian" in str(r), r)
    check("nothing was saved about them", sql(f"SELECT count(*) FROM users WHERE username = 'young_{RUN}'") == "0")
    s, site = api("GET", "/site")
    check("the privacy policy can say who runs the site", site["operator_name"] == "Test & Co" and site["contact_email"] == "hello@example.com", site)


def main():
    if "--delete-everything" not in sys.argv:
        sys.exit(__doc__)
    if "docker-compose.prod.yml" not in (ROOT / ".env").read_text() or "DOMAIN=localhost" not in (ROOT / ".env").read_text():
        sys.exit("This only runs on a DOMAIN=localhost setup made by scripts/setup-server.sh")
    wait_healthy()
    refuses_unsafe_settings()
    https_and_doors()
    minimum_age()

    name = f"keeper_{RUN}"
    s, me = api("POST", "/auth/register", {"email": f"{name}@test.com", "password": "password123", "username": name, "display_name": "Ünïcode 🎈", "birth_date": "1990-05-17", "country": "MY"}, headers={"X-Forwarded-For": "6.6.6.6", "X-Real-IP": "6.6.6.6"})
    check("someone can sign up", s == 200, me)
    ips = sql(f"SELECT string_agg(DISTINCT ip, ',') FROM sessions se JOIN users u ON u.id = se.user_id WHERE u.username = '{name}'")
    check("the app sees the visitor's real address, not the proxy's or a made-up one", ips in ("127.0.0.1", "::1"), ips)
    token = me["token"]
    clip = upload(token, (ROOT / "scripts/fixtures/voice.webm").read_bytes())
    original = fetch_audio(token, clip["id"])
    check("the file plays back", original[0] == 200 and len(original[2]) > 500, original[:2])

    # The key in a banned person's link opens the decision for good.
    key = f"appealkey{RUN}"
    for path in (f"/support/appeal?key={key}", f"/api/appeals/{key}"):
        sh("curl", "-sk", "-o", "/dev/null", f"https://localhost{path}")
    sh("curl", "-sk", "-o", "/dev/null", f"https://localhost/about?seen={RUN}")
    log = compose("logs", "web").stdout
    check("links to appeal a ban stay out of the log", f"seen={RUN}" in log and key not in log, [line for line in log.splitlines() if key in line])

    # A stand-in for Backblaze or R2.
    sh("docker", "rm", "-f", "human-offsite-test", ok=False)
    network = json.loads(compose("config", "--format", "json").stdout)["networks"]["default"]["name"]
    sh("docker", "run", "-d", "--name", "human-offsite-test", "--network", network, "-e", "AWS_ACCESS_KEY_ID=offkey", "-e", "AWS_SECRET_ACCESS_KEY=offsecret", "chrislusf/seaweedfs:4.59", "mini", "-dir=/data")
    ip = json.loads(sh("docker", "inspect", "human-offsite-test").stdout)[0]["NetworkSettings"]["Networks"][network]["IPAddress"]
    set_env(OFFSITE_ENDPOINT=f"http://{ip}:8333", OFFSITE_BUCKET="offsite", OFFSITE_ACCESS_KEY="offkey", OFFSITE_SECRET_KEY="offsecret")
    rclone = ["run", "--rm", "-T", "--entrypoint", "rclone", "-e", "RCLONE_CONFIG_O_TYPE=s3", "-e", "RCLONE_CONFIG_O_PROVIDER=Other", "-e", f"RCLONE_CONFIG_O_ENDPOINT=http://{ip}:8333", "-e", "RCLONE_CONFIG_O_ACCESS_KEY_ID=offkey", "-e", "RCLONE_CONFIG_O_SECRET_ACCESS_KEY=offsecret", "backup"]
    for _ in range(30):
        if compose(*rclone, "mkdir", "o:offsite", ok=False).returncode == 0:
            break
        time.sleep(1)

    r = sh("scripts/backup.sh")
    check("a backup is made and test-restored", "restores fine: 1 accounts" in r.stdout, r.stdout + r.stderr)
    names = compose(*rclone, "lsf", "-R", "o:offsite").stdout
    # Encrypted names are only letters and digits; every real one has a dot (.dump, .m4a).
    check("the off-site copy hides even the file names", names.strip() and "." not in names, names)
    dump = sorted(p.name for p in (ROOT / "backups/db").glob("*.dump"))[-1]

    # Life goes on after the backup: a new account, and the file goes away.
    s, late = api("POST", "/auth/register", {"email": f"late{RUN}@test.com", "password": "password123", "username": f"late_{RUN}", "display_name": "Late", "birth_date": "1990-05-17", "country": "MY"})
    check("someone signs up after the backup", s == 200, late)

    r = compose("run", "--rm", "-T", "backup", "restore", dump, ok=False)
    check("restoring under a running app is refused", r.returncode and "Stop it first" in r.stderr, r)

    # 1. The server's disk is lost, but backups/ is not.
    compose("down", "-v")
    compose("up", "-d", "--wait", "--wait-timeout", "300")
    wait_healthy()
    s, _ = api("POST", "/auth/login", {"identifier": name, "password": "password123"})
    check("everything is gone", s >= 400, s)
    r = compose("run", "--rm", "-T", "backup", "now", ok=False)
    check("a wiped server leaves the backups alone", r.returncode and "storage was wiped" in r.stderr, r)
    sh("scripts/restore.sh", dump, "--yes")
    wait_healthy()
    back(name, clip, original, late, "the server's own copy")

    # 2. The whole server is lost: a new one, with only .env and the off-site copy.
    compose("down", "-v")
    shutil.rmtree(ROOT / "backups")
    compose("up", "-d", "--wait", "--wait-timeout", "300")
    wait_healthy()
    r = compose("run", "--rm", "-T", "backup", "now", ok=False)
    check("a new server can't overwrite the old one's off-site copy", r.returncode and "from another server" in r.stderr, r)
    set_pass = ["-e", "OFFSITE_PASSPHRASE=not-the-right-passphrase"]
    r = compose("run", "--rm", "-T", *set_pass, "backup", "fetch", ok=False)
    check("the wrong passphrase opens nothing", r.returncode and "can't be opened" in r.stderr, r)
    sh("scripts/restore.sh", "--offsite", dump, "--yes")
    wait_healthy()
    back(name, clip, original, late, "the off-site copy")
    r = sh("scripts/backup.sh")
    check("backups carry on after the move", "Done:" in r.stdout, r.stdout)

    # 3. A copy made before 27 December 2026, on Windows: plain text, with its own line ends.
    text = compose("exec", "-T", "db", "pg_dump", "-U", "social", "--clean", "--if-exists", "social").stdout
    (ROOT / "backups/db-20261215-120000.sql").write_text("\ufeff" + text, encoding="utf-8", newline="\r\n")
    r = sh("scripts/restore.sh")
    check("a backup from an older version is listed", "db-20261215-120000.sql" in r.stdout, r.stdout)
    sh("scripts/restore.sh", "db-20261215-120000.sql", "--yes")
    wait_healthy()
    back(name, clip, original, late, "a backup from an older version")

    r = sh("scripts/launch-check.sh", ok=False)
    print(r.stdout)
    fixes = [line for line in r.stdout.splitlines() if "FIX" in line]
    check("the launch check only misses the email provider", fixes and all("SMTP_HOST" in f or "GB of disk" in f for f in fixes), r.stdout + r.stderr)
    sh("docker", "rm", "-f", "human-offsite-test")
    print("\nThe production setup works.")


def back(name, clip, original, late, source):
    s, r = api("POST", "/auth/login", {"identifier": name, "password": "password123"})
    check(f"the account is back from {source}", s == 200 and r["user"]["display_name"] == "Ünïcode 🎈", r)
    check("with its file, unchanged", fetch_audio(r["token"], clip["id"]) == original)
    s, _ = api("POST", "/auth/login", {"identifier": late["user"]["username"], "password": "password123"})
    check("and the database is from the moment of the backup", s >= 400, s)
    kept = sql("SELECT datname FROM pg_database WHERE datname LIKE 'before_restore%'", "postgres")
    check("what was there before is kept", kept, kept)


if __name__ == "__main__":
    os.chdir(ROOT)
    main()
