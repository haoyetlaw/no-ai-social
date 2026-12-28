// Measures the API on the database that seed.py filled. No packages needed (Node 22+), but psql is.
//
//   node scripts/perf/load.mjs each [requests]            every main request on its own, one at a time
//   node scripts/perf/load.mjs people <online> [seconds]  that many people using the app at once
//   node scripts/perf/load.mjs live <connections>         open live connections, then time messages
//   node scripts/perf/load.mjs uploads <how many> <file> [at once]  a photo or video, until it's ready to post
//
// Add --json=file to save the numbers. API_URL, DATABASE_URL and JWT_SECRET say where to look.
// LIVE_URL=ws://localhost:8080/api sends the live connections through the web server, as in real use.
// Only for a test server: it posts likes, comments and messages as the made-up people.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";

const API = process.env.API_URL || "http://127.0.0.1:8000/api";
const LIVE = process.env.LIVE_URL || API.replace("http", "ws");
const DB = process.env.DATABASE_URL || "postgres://social:social@127.0.0.1:5432/social";
const SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
/** Someone using the app does something that reaches the server about this often. */
const SECONDS_BETWEEN_ACTIONS = 10;

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const saveTo = process.argv.find((a) => a.startsWith("--json="))?.slice(7);
const agent = new http.Agent({ keepAlive: true, maxSockets: 2000 });
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const query = (sql) => JSON.parse(execFileSync("psql", [DB, "-XAtc", `SELECT coalesce(json_agg(x), '[]') FROM (${sql}) x`], { maxBuffer: 1 << 28 }).toString());

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function token(session, user) {
  const body = `${b64({ typ: "JWT", alg: "HS256" })}.${b64({ sub: user, sid: session, exp: Math.floor(Date.now() / 1000) + 86400 })}`;
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

const times = {}; // name → milliseconds
const failed = {}; // "name status" → how many
function call(who, name, path, { method = "GET", body } = {}) {
  return new Promise((done) => {
    const started = performance.now();
    const data = body && JSON.stringify(body);
    const end = (status, text = "") => {
      (times[name] ||= []).push(performance.now() - started);
      if (status >= 400 || !status) failed[`${name} ${status}`] = (failed[`${name} ${status}`] || 0) + 1;
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* an error page */
      }
      done(status < 400 ? json : null);
    };
    const req = http.request(API + path, { agent, method, headers: { authorization: `Bearer ${who.token}`, "x-real-ip": who.ip, ...(data && { "content-type": "application/json", "content-length": Buffer.byteLength(data) }) } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => end(res.statusCode, Buffer.concat(parts).toString()));
      res.on("error", () => end(0));
    });
    req.setTimeout(30000, () => req.destroy());
    req.on("error", () => end(0));
    req.end(data);
  });
}

// ---------- who and what ----------

const online = Number(args[1]) || 0;
const people = query(`SELECT s.id AS sid, u.id, u.username::text AS name FROM (SELECT * FROM users TABLESAMPLE BERNOULLI (${args[0] === "each" ? 5 : 60}) LIMIT ${Math.max(3000, args[0] === "each" ? 0 : online)}) u JOIN sessions s ON s.user_id = u.id`)
  .map((p, i) => ({ ...p, token: token(p.sid, p.id), ip: `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}` }));
const byId = new Map(people.map((p) => [p.id, p]));
// Popular people and posts are looked at more, like in real life.
const popular = query("SELECT username::text AS name FROM users WHERE NOT is_private ORDER BY follower_count DESC LIMIT 2000").map((u) => u.name);
const posts = query("SELECT p.id FROM posts p JOIN users u ON u.id = p.author_id WHERE NOT u.is_private ORDER BY p.created_at DESC LIMIT 20000").map((p) => p.id);
const chats = query(`SELECT c.id, array_agg(m.user_id) AS members FROM (SELECT * FROM conversations TABLESAMPLE BERNOULLI (30) LIMIT 60000) c JOIN conversation_members m ON m.conversation_id = c.id GROUP BY c.id`)
  .filter((c) => c.members.some((m) => byId.has(m))).slice(0, 5000);
const words = ["morning", "coffee", "light", "garden", "kabe", "summer rain", "milo", "photo today", "walk home", "sunset beach"];
const names = ["ana", "leo", "chen", "maya t", "hana_k", "victor", "rosa", "zoe", "ito", "okafor"];
if (people.length < 100 || !chats.length) throw new Error("Fill the database with seed.py first");

// What newer features need. Left out on a server from before they were there.
const has = (table) => query(`SELECT to_regclass('${table}') IS NOT NULL AS yes`)[0].yes;
const newer = has("post_views") && has("close_friends") && {
  answered: query("SELECT parent_id AS id FROM comments WHERE parent_id IS NOT NULL LIMIT 2000").map((c) => c.id),
  parts: query("SELECT post_id AS id FROM series_posts TABLESAMPLE BERNOULLI (5) LIMIT 2000").map((p) => p.id),
  highlights: query("SELECT u.username::text AS name FROM (SELECT DISTINCT owner_id FROM highlights LIMIT 2000) h JOIN users u ON u.id = h.owner_id WHERE NOT u.is_private").map((u) => u.name),
  // The people with the most posts have the most to add up.
  creators: query("SELECT s.id AS sid, u.id FROM (SELECT author_id AS id FROM posts GROUP BY 1 ORDER BY count(*) DESC LIMIT 300) u JOIN sessions s ON s.user_id = u.id")
    .map((p, i) => ({ ...p, token: token(p.sid, p.id), ip: `10.99.${i >> 8}.${i & 255}` })),
};

// ---------- what people do ----------

const act = {
  /** Everything the app asks for when it opens on Home. */
  async open(p) {
    const wide = Math.random() < 0.4; // a computer also shows the column on the right
    const feed = call(p, "Home", "/feed?type=all").then((r) => (p.cursor = r?.next_cursor));
    await Promise.all([
      feed,
      call(p, "Me", "/me"),
      call(p, "Chat list", "/conversations"),
      call(p, "Notification count", "/notifications/unread"),
      call(p, "Stories", "/stories/feed"),
      call(p, "Live ticket", "/ws/ticket", { method: "POST" }),
      ...(wide ? [call(p, "Trending tags", "/tags/trending"), call(p, "Explore, one kind", "/explore?type=videos"), call(p, "Suggested people", "/me/suggestions")] : []),
    ]);
  },
  async scroll(p) {
    const r = await call(p, p.cursor ? "Home, next page" : "Home", `/feed?type=all${p.cursor ? `&cursor=${encodeURIComponent(p.cursor)}` : ""}`);
    p.cursor = r?.next_cursor;
    if (newer) await act.views(p);
  },
  /** The app says which posts were on the screen, a few at a time. */
  views: (p) => call(p, "Posts seen", "/views", { method: "POST", body: { seen: Array.from({ length: 4 }, () => pick(posts)), finished: [] } }),
  async post(p) {
    const id = pick(posts);
    await Promise.all([call(p, "One post", `/posts/${id}`), call(p, "Comments", `/posts/${id}/comments${newer ? "?sort=top" : ""}`)]);
  },
  like: (p) => call(p, "Like", `/posts/${pick(posts)}/like`, { method: "POST" }),
  comment: (p) => call(p, "Comment", `/posts/${pick(posts)}/comments`, { method: "POST", body: { body: "Lovely light in this one" } }),
  explore: (p) => call(p, "Explore", `/explore?type=all&offset=${pick([0, 0, 0, 24, 48])}`),
  shorts: (p) => call(p, "Shorts", `/reels?offset=${pick([0, 0, 10, 20, 30])}`),
  async search(p) {
    if (newer) return act.searchAll(p);
    await Promise.all([
      call(p, "Search people", `/search/users?q=${encodeURIComponent(pick(names))}`),
      call(p, "Search posts", `/search/posts?q=${encodeURIComponent(pick(words))}`),
      call(p, "Search tags", `/search/tags?q=tag${Math.floor(Math.random() * 100)}`),
    ]);
  },
  /** Since search has a first page with a bit of everything. */
  async searchAll(p) {
    const q = encodeURIComponent(pick(Math.random() < 0.5 ? names : words));
    await Promise.all([call(p, "Search people", `/search/users?q=${q}`), call(p, "Search, first page", `/search/top?q=${q}`), call(p, "Search tags", `/search/tags?q=${q}`), call(p, "Search series", `/search/series?q=${q}`)]);
  },
  async profile(p) {
    const u = Math.random() < 0.6 ? pick(popular) : pick(people).name;
    await Promise.all([call(p, "Profile", `/users/${u}`), call(p, "Profile posts", `/users/${u}/posts`)]);
  },
  async notifications(p) {
    await call(p, "Notifications", "/notifications");
    await call(p, "Notifications seen", "/notifications/seen", { method: "POST" });
  },
  async chat() {
    const c = pick(chats);
    const p = byId.get(c.members.find((m) => byId.has(m)));
    await Promise.all([
      call(p, "Open a chat", `/conversations/${c.id}/messages`),
      call(p, "Chat keys", `/conversations/${c.id}/keys`).then((k) => (c.keys = k)),
      call(p, "Mark read", `/conversations/${c.id}/read`, { method: "POST" }),
    ]);
  },
  async send() {
    const c = pick(chats);
    const p = byId.get(c.members.find((m) => byId.has(m)));
    await sendMessage(p, c);
    // Apps that are open count their unread chats again when a message arrives.
    await Promise.all(c.members.filter((m) => m !== p.id && byId.has(m)).slice(0, 2).map((m) => call(byId.get(m), "Chat list", "/conversations")));
  },
};
const often = { open: 10, scroll: 30, post: 10, like: 12, comment: 2, explore: 5, shorts: 8, search: 4, profile: 6, notifications: 4, chat: 4, send: 5 };
const deck = Object.entries(often).flatMap(([k, n]) => Array(n).fill(k));

const nonce = Buffer.alloc(24, 1).toString("base64");
async function sendMessage(p, c) {
  c.keys ||= await call(p, "Chat keys", `/conversations/${c.id}/keys`);
  if (!c.keys) return null;
  const devices = c.keys.members.flatMap((m) => m.devices.map((d) => [m.user_id, d.id]));
  return call(p, "Send a message", `/conversations/${c.id}/messages`, {
    method: "POST",
    body: {
      kind: "text",
      sender_device: devices.find(([u]) => u === p.id)?.[1],
      sealed: { nonce, ciphertext: Buffer.alloc(80, 2).toString("base64") },
      envelopes: devices.map(([, id]) => ({ device_id: id, nonce, ciphertext: Buffer.alloc(48, 3).toString("base64") })),
    },
  });
}

// ---------- results ----------

const at = (list, q) => list[Math.min(list.length - 1, Math.floor(list.length * q))];
function report(extra = {}) {
  const rows = Object.entries(times).filter(([, list]) => list.length).map(([name, list]) => {
    list.sort((a, b) => a - b);
    return { name, count: list.length, median: +at(list, 0.5).toFixed(1), p95: +at(list, 0.95).toFixed(1), max: +list.at(-1).toFixed(1) };
  }).sort((a, b) => b.p95 - a.p95);
  console.log(`${"".padEnd(22)}${"count".padStart(8)}${"median ms".padStart(11)}${"95% under".padStart(11)}${"slowest".padStart(10)}`);
  for (const r of rows) console.log(`${r.name.padEnd(22)}${String(r.count).padStart(8)}${r.median.toFixed(1).padStart(11)}${r.p95.toFixed(1).padStart(11)}${r.max.toFixed(1).padStart(10)}`);
  if (Object.keys(failed).length) console.log("Failed:", failed);
  if (saveTo) writeFileSync(saveTo, JSON.stringify({ ...extra, failed, rows }, null, 1));
}

async function each() {
  const n = Number(args[1]) || 30;
  // One of everything per round, as a different person each time.
  for (let i = 0; i < n; i++) {
    const p = pick(people);
    const u = i % 2 ? pick(popular) : pick(people).name;
    const id = pick(posts);
    const first = await call(p, "Home", "/feed?type=all");
    if (first?.next_cursor) await call(p, "Home, next page", `/feed?type=all&cursor=${encodeURIComponent(first.next_cursor)}`);
    const creator = newer && pick(newer.creators);
    for (const [name, path, as] of [
      ["Me", "/me"], ["New posts count", `/feed/new?type=all&since=${encodeURIComponent(new Date(Date.now() - 36e5).toISOString())}`],
      ["Chat list", "/conversations"], ["Notification count", "/notifications/unread"], ["Notifications", "/notifications"],
      ["Notifications, one tab", "/notifications?filter=mentions"], ["Stories", "/stories/feed"], ["Trending tags", "/tags/trending"],
      ["Suggested people", "/me/suggestions"], ["Explore", "/explore?type=all"], ["Explore, one kind", "/explore?type=videos"], ["Shorts", "/reels"],
      ["Search people", `/search/users?q=${encodeURIComponent(names[i % names.length])}`], ["Search posts", `/search/posts?q=${encodeURIComponent(words[i % words.length])}`],
      ["Search, first page", `/search/top?q=${encodeURIComponent(words[i % words.length])}`], ["Search, misspelled", "/search/top?q=mornign%20cofee"], ["Search series", "/search/series?q=coffee"],
      ["Search tags", "/search/tags?q=tag1"], ["A tag's posts", `/tags/tag${1 + (i % 20)}/posts`], ["Profile", `/users/${u}`], ["Profile posts", `/users/${u}/posts`],
      ["Followers", `/users/${pick(popular.slice(0, 50))}/followers`], ["One post", `/posts/${id}`], ["Comments", `/posts/${id}/comments`], ["Saved", "/me/saved"],
      ["Visitor's Home", "/feed?guest=1"], ...(newer && [
        ["Explore, newest", "/explore?type=all&sort=new"], ["Comments, most liked", `/posts/${id}/comments?sort=top`], ["Comments, newest", `/posts/${id}/comments?sort=new`],
        ["Answers", `/comments/${pick(newer.answered)}/replies`], ["Your posts' comments", "/me/comments", creator], ["Not answered yet", "/me/comments?filter=waiting", creator],
        ["Hidden comments", "/me/comments?filter=hidden", creator], ["Your numbers", "/me/numbers?days=28", creator], ["Your numbers, 90 days", "/me/numbers?days=90", creator],
        ["A video's series", `/posts/${pick(newer.parts)}/series`], ["Someone's series", `/users/${u}/series`], ["Highlights", `/users/${pick(newer.highlights)}/highlights`],
        ["Close friends", "/me/close-friends"], ["Story archive", "/me/stories/archive", creator], ["Search messages", "/messages/searchable"],
      ]) || [],
    ]) await call(as || (name === "Visitor's Home" ? { token: "", ip: p.ip } : p), name, path);
    await act.like(p);
    await act.comment(p);
    if (newer) await act.views(p);
    await act.chat();
    await sendMessage(...((c) => [byId.get(c.members.find((m) => byId.has(m))), c])(pick(chats)));
  }
  report();
}

/** New actions keep coming at the same pace even when answers get slow, as they would from real people. */
async function crowd() {
  const seconds = Number(args[2]) || 40;
  const rate = online / SECONDS_BETWEEN_ACTIONS;
  const here = people.slice(0, online);
  const warm = 8;
  let busy = 0, skipped = 0, most = 0;
  const start = performance.now();
  let cleared = false;
  for (let i = 0; ; i++) {
    const due = start + (i * 1000) / rate;
    const now = performance.now();
    if (now - start > (seconds + warm) * 1000) break;
    if (!cleared && now - start > warm * 1000) {
      cleared = true;
      for (const k of [...Object.keys(times)]) delete times[k];
      for (const k of [...Object.keys(failed)]) delete failed[k];
    }
    if (due > now) await wait(due - now);
    // Far behind: count it instead of piling up more.
    if (busy > 3000) { skipped++; continue; }
    busy++;
    most = Math.max(most, busy);
    act[pick(deck)](pick(here)).finally(() => busy--);
  }
  const requests = Object.values(times).reduce((n, l) => n + l.length, 0);
  const cpu = process.cpuUsage();
  const summary = { online, rate, seconds, requests_per_second: Math.round(requests / seconds), most_at_once: most, given_up: skipped };
  const all = Object.values(times).flat().sort((a, b) => a - b);
  summary.median = +at(all, 0.5).toFixed(1);
  summary.p95 = +at(all, 0.95).toFixed(1);
  summary.p99 = +at(all, 0.99).toFixed(1);
  summary.load_test_cpu_cores = +((cpu.user + cpu.system) / 1e6 / (seconds + warm)).toFixed(2);
  console.log(summary);
  report(summary);
  process.exit();
}

async function connections() {
  const n = online;
  const heard = new Map(); // message id → when it was sent
  const delays = [];
  let open = 0, refused = 0;
  const t0 = performance.now();
  const connect = async (p) => {
    const t = await call(p, "Live ticket", "/ws/ticket", { method: "POST" });
    if (!t) return void refused++;
    await new Promise((done) => {
      const ws = new WebSocket(`${LIVE}/ws?ticket=${t.ticket}&client=${p.sid}`);
      ws.onopen = () => { open++; done(); };
      ws.onerror = (e) => { refused++; failed[`Connecting: ${e.message}`] = (failed[`Connecting: ${e.message}`] || 0) + 1; done(); };
      ws.onmessage = (e) => {
        const ev = JSON.parse(e.data);
        if (ev.type === "message") delays.push([ev.message.id, performance.now(), p.id]);
      };
    });
  };
  const list = Array.from({ length: n }, (_, i) => people[i % people.length]);
  const lanes = 100;
  await Promise.all(Array.from({ length: lanes }, async (_, l) => { for (let i = l; i < n; i += lanes) await connect(list[i]); }));
  const opening = (performance.now() - t0) / 1000;
  console.log(`${open} connected in ${opening.toFixed(1)} s, ${refused} refused`);
  const rate = Math.max(5, n / 100);
  const secs = 20;
  for (let i = 0; i < rate * secs; i++) {
    const c = pick(chats);
    const p = byId.get(c.members.find((m) => byId.has(m)));
    const sent = performance.now();
    sendMessage(p, c).then((m) => m && heard.set(m.id, sent));
    await wait(1000 / rate);
  }
  await wait(2000);
  times["Until it's on screen"] = delays.filter(([id]) => heard.has(id)).map(([id, when]) => when - heard.get(id));
  report({ connections: open, refused, seconds_to_open: +opening.toFixed(1), messages_per_second: rate });
  process.exit();
}

async function uploads() {
  const file = args[2];
  const type = /\.mp4$/.test(file) ? "video/mp4" : "image/jpeg";
  const blob = new Blob([readFileSync(file)], { type });
  const started = performance.now();
  let left = online;
  const one = async () => {
    const p = pick(people);
    const form = new FormData();
    form.append("file", blob, `file.${type.split("/")[1]}`);
    const t = performance.now();
    const headers = { authorization: `Bearer ${p.token}`, "x-real-ip": p.ip };
    const r = await fetch(`${API}/media`, { method: "POST", headers, body: form });
    if (!r.ok) return void (failed[`Upload ${r.status}`] = (failed[`Upload ${r.status}`] || 0) + 1);
    (times["Upload"] ||= []).push(performance.now() - t);
    let m = await r.json();
    while (m.status === "processing") {
      await wait(500);
      m = await (await fetch(`${API}/media/${m.id}`, { headers })).json();
    }
    (times[`Until it's ${m.status}`] ||= []).push(performance.now() - t);
  };
  await Promise.all(Array.from({ length: Number(args[3]) || 4 }, async () => { while (left-- > 0) await one(); }));
  console.log(`${(online / ((performance.now() - started) / 60000)).toFixed(0)} a minute`);
  report();
}

const run = { each, people: crowd, live: connections, uploads }[args[0]];
if (!run || (args[0] !== "each" && !online)) {
  console.log("Usage: load.mjs each [requests] | people <online> [seconds] | live <connections> | uploads <how many> <file> [at once]");
  process.exit(1);
}
await run();
