# Times the main read endpoints against a running API. Usage:
#   python scripts/perf/bench.py [runs per endpoint] [output.json]
# Expects the "perfme" account described in scripts/perf/README.md.
import json, statistics, sys, time, urllib.request
BASE = "http://127.0.0.1:8000/api"
tok = json.load(urllib.request.urlopen(urllib.request.Request(BASE + "/auth/login", data=json.dumps({"identifier": "perfme", "password": "Sup3rSecret!pass"}).encode(), headers={"content-type": "application/json"})))["token"]
H = {"authorization": "Bearer " + tok}
PID = json.load(urllib.request.urlopen(urllib.request.Request(BASE + "/explore", headers=H)))["items"][0]["id"]
paths = ["/feed", "/feed?type=videos", "/explore", "/explore?type=photos", "/reels", "/notifications", "/notifications/unread",
 "/users/user123", "/users/user123/posts", "/users/user123/followers", "/me/suggestions", "/search/users?q=user12",
 "/search/posts?q=caption", "/tags/tag42/posts", "/tags/trending", "/search/tags?q=tag4", "/posts/" + PID, "/posts/" + PID + "/comments",
 "/stories/feed", "/conversations", "/admin/stats", "/admin/overview", "/admin/users", "/admin/posts", "/me/saved"]
N = int(sys.argv[1]) if len(sys.argv) > 1 else 15
out = {}
for p in paths:
    ts = []
    for i in range(N):
        t = time.perf_counter()
        try:
            r = urllib.request.urlopen(urllib.request.Request(BASE + p, headers=H)); r.read(); code = r.status
        except urllib.error.HTTPError as e:
            code = e.code
        ts.append((time.perf_counter() - t) * 1000)
    out[p] = round(statistics.median(ts), 1)
    print(f"{p:40s} {code} median {out[p]:8.1f} ms")
json.dump(out, open(sys.argv[2] if len(sys.argv) > 2 else "bench.json", "w"), indent=1)
