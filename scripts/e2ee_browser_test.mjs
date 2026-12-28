/**
 * Encrypted chats and calls, checked in real browsers: three people in a group, and what the
 * server ends up with. Needs Playwright with Chromium and the stack in DEV_MODE.
 *
 *   node scripts/e2ee_browser_test.mjs [base_url] [folder with photo.jpg and clip.mp4]
 *
 * photo.jpg should carry EXIF data and clip.mp4 a location ("+48.8584"), to see them removed.
 * Set SHOTS to a folder to save screenshots.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");
const sodium = createRequire(new URL("../web/package.json", import.meta.url))("libsodium-wrappers");
await sodium.ready;
const b64 = (bytes) => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);

const BASE = (process.argv[2] || "http://localhost:8080").replace(/\/$/, "");
// The API itself, past the limits nginx has for one address: all the browsers here share it.
const API = (process.env.E2E_API_URL || process.argv[2] || "http://localhost:8000").replace(/\/$/, "");
const FILES = process.argv[3];
const RUN = Math.random().toString(36).slice(2, 8);
let passed = 0;
const check = (name, ok, detail) => {
  if (!ok) throw new Error(`FAIL ${name} ${JSON.stringify(detail ?? "").slice(0, 500)}`);
  passed++;
  console.log(`ok    ${name}`);
};
async function call(method, path, body, token) {
  const r = await fetch(`${API}/api${path}`, { method, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}

const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
const problems = [];
async function person(name) {
  const username = `${name}_${RUN}`;
  const r = await call("POST", "/auth/register", { email: `${username}@test.com`, password: "password123", username, display_name: name[0].toUpperCase() + name.slice(1) });
  const context = await browser.newContext({ permissions: ["microphone", "camera"], viewport: { width: 1280, height: 860 }, deviceScaleFactor: process.env.SHOTS ? 2 : 1 });
  await context.addInitScript((t) => localStorage.setItem("token", t), r.token);
  const page = await context.newPage();
  page.on("console", (m) => /Content Security Policy|Refused to/.test(m.text()) && problems.push(`${name}: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  return { name, username, token: r.token, context, page };
}
const hasKey = async (p) => {
  const made = p.page.waitForResponse((r) => r.url().endsWith("/api/e2ee/devices") && r.request().method() === "POST");
  await p.page.goto(`${BASE}/messages`);
  await made;
};
const type = async (p, text) => {
  await p.page.fill(".composer-input", text);
  await p.page.press(".composer-input", "Enter");
};
const sees = (p, text) => p.page.locator(".bubble", { hasText: text }).first().waitFor({ timeout: 10_000 });
const shot = (p, name) => process.env.SHOTS && p.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });

try {
  const [ann, bo, cy, di] = await Promise.all(["ann", "bo", "cy", "di"].map(person));
  await Promise.all([ann, bo, cy].map(hasKey));
  const group = await call("POST", "/conversations", { usernames: [bo.username, cy.username], title: "Weekend trip" }, ann.token);
  await Promise.all([ann, bo, cy].map((p) => p.page.goto(`${BASE}/messages/${group.id}`)));
  await ann.page.locator(".e2ee-note.on").waitFor();
  check("a new group says it's end-to-end encrypted", true);

  // ---- text
  await type(ann, "Meet at the blue door");
  await Promise.all([sees(bo, "Meet at the blue door"), sees(cy, "Meet at the blue door")]);
  check("everyone in the group reads a message", true);
  await type(bo, "On my way");
  await sees(ann, "On my way");
  let raw = JSON.stringify(await call("GET", `/conversations/${group.id}/messages`, null, ann.token));
  check("the server has no readable copy", !raw.includes("blue door") && raw.includes('"sealed"'), raw);
  await bo.page.reload();
  await sees(bo, "Meet at the blue door");
  await bo.page.locator(".conv-preview", { hasText: "On my way" }).waitFor();
  check("messages open again after a reload", true);

  // ---- photo and video
  if (FILES) {
    // Keep decrypted files so their contents can be checked.
    await cy.context.addInitScript(() => {
      window.blobs = [];
      const make = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (b) => (b instanceof Blob && window.blobs.push(b), make(b));
    });
    await cy.page.reload();
    await ann.page.setInputFiles(".thread-composer input[type=file]", [`${FILES}/photo.jpg`, `${FILES}/clip.mp4`]);
    await ann.page.fill(".composer-input", "The view");
    await ann.page.locator(".send-round:not([disabled])").waitFor({ timeout: 20_000 });
    await shot(ann, "ready-to-send");
    await ann.page.click(".send-round");
    const img = cy.page.locator('.bubble img.msg-img[src^="blob:"]').first();
    await img.waitFor({ timeout: 15_000 });
    const size = await img.evaluate(async (el) => (await el.decode(), [el.naturalWidth, el.naturalHeight]));
    check("a photo arrives, turned the right way up", size[0] === 800 && size[1] === 1200, size);
    const inBlobs = (text) => cy.page.evaluate(async (t) => (await Promise.all(window.blobs.map(async (b) => new TextDecoder("latin1").decode(await b.arrayBuffer())))).some((x) => x.includes(t)), text);
    check("the test photo had camera details", readFileSync(`${FILES}/photo.jpg`, "latin1").includes("SECRETCAMERA"));
    check("which were removed before sending", !(await inBlobs("SECRETCAMERA")) && !(await inBlobs("Exif")));
    await cy.page.locator('.bubble button[aria-label="Play video"]').click();
    const video = cy.page.locator("video.lightbox-media");
    await video.waitFor({ timeout: 15_000 });
    await cy.page.waitForFunction(() => document.querySelector("video.lightbox-media")?.currentTime > 0.3);
    check("a video plays", await video.evaluate((v) => v.videoWidth === 640));
    check("the test video had a location", readFileSync(`${FILES}/clip.mp4`, "latin1").includes("48.8584"));
    check("which was removed before sending", !(await inBlobs("48.8584")) && !(await inBlobs("SECRETPLACE")));
    const saved = cy.page.waitForEvent("download");
    await cy.page.click(".lightbox .lb-btn");
    check("and can be downloaded", (await saved).suggestedFilename() === "video.mp4");
    await cy.page.keyboard.press("Escape");
    const list = await call("GET", `/conversations/${group.id}/messages`, null, bo.token);
    const photo = list.items.find((m) => m.kind === "image");
    const stored = Buffer.from(await (await fetch(BASE + photo.attachment_url)).arrayBuffer());
    check("storage holds only scrambled bytes", stored.length > 1000 && stored[0] !== 0xff && !stored.includes("JFIF"), stored.subarray(0, 8));
    check("the caption is sealed too", !JSON.stringify(list).includes("The view"));
    await sees(cy, "The view");
    await cy.page.locator('.thread-head button[aria-label="Chat details"]').first().click();
    await cy.page.locator('.shared-cell img[src^="blob:"]').first().waitFor();
    check("shared photos open in the details panel", (await cy.page.locator(".shared-cell").count()) === 2);
    await shot(cy, "group-details");
    await cy.page.keyboard.press("Escape");
  }

  // ---- voice message
  await ann.page.click('button[aria-label="Record a voice message"]');
  await ann.page.waitForTimeout(1600);
  await ann.page.click('button[aria-label="Send voice message"]');
  const play = bo.page.locator('.bubble button[aria-label="Play voice message"]:not([disabled])').first();
  await play.waitFor({ timeout: 10_000 });
  await play.click();
  await bo.page.waitForFunction(() => document.querySelector("audio.voice-el")?.currentTime > 0.3);
  check("a voice message plays", true);

  // ---- GIF
  await bo.page.click('button[aria-label="Stickers and GIFs"]');
  await bo.page.getByRole("tab", { name: "GIFs" }).click();
  await bo.page.locator(".panel-grid.gifs .panel-tile").first().click();
  await ann.page.locator('.msg:not(.mine) img.msg-img[src*="/media/gifs/"]').first().waitFor();
  raw = await call("GET", `/conversations/${group.id}/messages`, null, ann.token);
  check("a GIF arrives, and the server isn't told which", raw.items.find((m) => m.kind === "gif").attachment_url === null, raw.items[0]);
  // ---- Sticker
  const picture = await bo.page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 120;
    c.getContext("2d").fillRect(20, 20, 80, 80);
    return c.toDataURL("image/png").split(",")[1];
  });
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(picture, "base64")], { type: "image/png" }), "s.png");
  form.append("name", `box${RUN}`);
  const made = await fetch(`${API}/api/stickers`, { method: "POST", headers: { Authorization: `Bearer ${bo.token}` }, body: form });
  check("make a sticker", made.ok, made.status);
  await bo.page.click('button[aria-label="Stickers and GIFs"]');
  await bo.page.locator(".sticker-send").first().click();
  const sticker = ann.page.locator(".msg:not(.mine) img.sticker-img").first();
  await sticker.waitFor();
  await ann.page.waitForFunction(() => document.querySelector(".msg:not(.mine) img.sticker-img")?.naturalWidth > 0);
  check("a sticker sent encrypted shows", true);
  await shot(ann, "group-chat");
  await shot(bo, "group-chat-bo");

  // ---- replies, unsending
  await ann.page.locator(".bubble", { hasText: "On my way" }).hover();
  await ann.page.locator(".msg", { hasText: "On my way" }).locator('button[aria-label="Reply"]').click();
  await type(ann, "Great");
  await cy.page.locator(".msg", { hasText: "Great" }).locator(".reply-quote-body", { hasText: "On my way" }).waitFor();
  check("a reply shows what it answers", true);

  // ---- people come and go
  await call("POST", `/conversations/${group.id}/members`, { usernames: [di.username] }, ann.token);
  await ann.page.locator(".sys-msg", { hasText: di.username }).waitFor();
  await type(ann, "Welcome Di");
  await sees(cy, "Welcome Di");
  raw = await call("GET", `/conversations/${group.id}/messages`, null, ann.token);
  check("adding someone without a key keeps the group encrypted", raw.items[0].encrypted, raw.items[0]);
  await hasKey(di);
  await di.page.goto(`${BASE}/messages/${group.id}`);
  await di.page.locator(".e2ee-failed").first().waitFor();
  check("new people can't read what was sent before", !(await di.page.locator(".thread").innerText()).includes("blue door"));
  await type(ann, "Hello again Di");
  await sees(di, "Hello again Di");
  check("and can read what comes after their key exists", true);
  await type(di, "Thanks all");
  await sees(bo, "Thanks all");
  await call("DELETE", `/conversations/${group.id}/members/${di.username}`, null, ann.token);
  await cy.page.reload();
  await sees(cy, "Thanks all");
  check("what someone wrote still opens after they leave", true);
  await type(ann, "Just us now");
  await sees(bo, "Just us now");
  check("the group keeps working after someone leaves", true);

  // ---- trouble on the way
  await ann.page.route("**/messages", (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
  await type(ann, "Do not lose this");
  await ann.page.getByText("Waiting for a connection").waitFor();
  check("a message waits in the chat while there's no connection", await ann.page.locator(".bubble", { hasText: "Do not lose this" }).isVisible());
  await ann.page.unroute("**/messages");
  await bo.page.locator(".bubble", { hasText: "Do not lose this" }).first().waitFor({ timeout: 25_000 });
  await ann.page.getByText("Waiting for a connection").waitFor({ state: "detached" });
  check("and goes out by itself, once", (await bo.page.locator(".bubble", { hasText: "Do not lose this" }).count()) === 1);

  // ---- reports: the reporter can share what only they can see
  await bo.page.locator(".msg", { has: bo.page.locator(".voice") }).first().hover();
  await bo.page.locator(".msg", { has: bo.page.locator(".voice") }).first().locator(".menu-wrap button, .menu button, [aria-haspopup]").first().click();
  await bo.page.getByText("Report", { exact: true }).click();
  await bo.page.getByText("It looks AI-generated").click();
  await bo.page.getByRole("button", { name: "Submit report" }).click();
  await bo.page.getByText("Thanks for letting us know").waitFor({ timeout: 15_000 });
  const admin = await call("POST", "/auth/login", { identifier: "admin@test.com", password: "password123" });
  if (admin.token) {
    const list = Object.values(await call("GET", "/admin/reports", null, admin.token)).filter((r) => r?.reporter === bo.username);
    check("a reported voice message comes with proof, and moderators can play it", list[0]?.proof === "verified" && list[0].evidence.kind === "voice" && !!list[0].evidence_file?.url, list);
  }
  await bo.page.getByRole("button", { name: "Close", exact: true }).last().click();

  // ---- a dropped live connection
  let socket;
  await cy.page.routeWebSocket(/api\/ws/, (ws) => { socket = ws; ws.connectToServer(); });
  await cy.page.goto(`${BASE}/messages/${group.id}`);
  await sees(cy, "Do not lose this");
  await cy.page.route("**/ws/ticket", (r) => r.abort());
  await socket.close();
  await type(ann, "Sent while Cy was offline");
  await sees(bo, "Sent while Cy was offline");
  await cy.page.waitForTimeout(500);
  check("without a connection it doesn't arrive", (await cy.page.locator(".bubble", { hasText: "while Cy was offline" }).count()) === 0);
  await cy.page.unroute("**/ws/ticket");
  await sees(cy, "Sent while Cy was offline");
  check("and shows up by itself when the connection returns", true);

  // ---- messages from an app that predates group encryption
  const old = await call("POST", "/auth/register", { email: `old_${RUN}@test.com`, password: "password123", username: `old_${RUN}`, display_name: "Old" });
  const pair = sodium.crypto_box_keypair();
  const dev = await call("POST", "/e2ee/devices", { public_key: b64(pair.publicKey) }, old.token);
  const odm = await call("POST", "/conversations", { usernames: [cy.username] }, old.token);
  const keys = await call("GET", `/conversations/${odm.id}/keys`, null, old.token);
  const sealFor = (payload) => keys.members.flatMap((m) => m.devices).map((d) => {
    const nonce = sodium.randombytes_buf(24);
    return { device_id: d.id, nonce: b64(nonce), ciphertext: b64(sodium.crypto_box_easy(JSON.stringify(payload), nonce, sodium.from_base64(d.public_key, sodium.base64_variants.ORIGINAL), pair.privateKey)) };
  });
  const post = (body) => call("POST", `/conversations/${odm.id}/messages`, { kind: "text", body: "", sender_device: dev.id, ...body }, old.token);
  check("the older format is still accepted", (await post({ envelopes: sealFor({ v: 1, c: odm.id, body: "From the old app" }) })).encrypted);
  // Someone who knows a message's key swaps the words under the sender's sealed hash.
  const key = sodium.randombytes_buf(32), n = sodium.randombytes_buf(24);
  const lock = (o) => sodium.crypto_secretbox_easy(sodium.pad(sodium.from_string(JSON.stringify({ c: odm.id, kind: "text", r: null, ...o })), 160), n, key);
  const v2 = (hashOf, sent) => post({ envelopes: sealFor({ v: 2, k: b64(key), h: b64(sodium.crypto_generichash(32, hashOf)) }), sealed: { nonce: b64(n), ciphertext: b64(sent) } });
  await v2(lock({ body: "Genuine" }), lock({ body: "Genuine" }));
  await v2(lock({ body: "Genuine" }), lock({ body: "Forged words" }));
  const tracker = lock({ kind: "gif", url: "https://tracker.example/x.gif" });
  await call("POST", `/conversations/${odm.id}/messages`, { kind: "gif", body: "", sender_device: dev.id, envelopes: sealFor({ v: 2, k: b64(key), h: b64(sodium.crypto_generichash(32, tracker)) }), sealed: { nonce: b64(n), ciphertext: b64(tracker) } }, old.token);
  await cy.page.goto(`${BASE}/messages/${odm.id}`);
  await sees(cy, "From the old app");
  await sees(cy, "Genuine");
  check("and still opens", true);
  await cy.page.locator(".e2ee-failed", { hasText: "couldn't be decrypted" }).waitFor();
  check("swapped words are refused", !(await cy.page.locator(".thread").innerText()).includes("Forged"));
  check("a sealed GIF can't point at someone's tracker", (await cy.page.locator('img[src*="tracker"]').count()) === 0);

  // ---- one-to-one, and a call
  const dm = await call("POST", "/conversations", { usernames: [bo.username] }, ann.token);
  await Promise.all([ann, bo].map((p) => p.page.goto(`${BASE}/messages/${dm.id}`)));
  await type(ann, "Call you?");
  await sees(bo, "Call you?");
  await ann.page.locator('button[aria-label^="Video call"]').click();
  await bo.page.click('button[aria-label="Answer"]', { timeout: 10_000 });
  for (const p of [ann, bo]) await p.page.locator(".call-seal", { hasText: "End-to-end encrypted" }).waitFor({ timeout: 20_000 });
  check("a video call connects, end-to-end encrypted", true);
  await ann.page.waitForFunction(() => document.querySelector("video.call-remote")?.videoWidth > 0);
  check("with picture", true);
  await bo.page.click('button[aria-label="End call"]');
  await ann.page.locator(".call-log").first().waitFor({ timeout: 10_000 });
  check("and shows in the chat when it ends", true);

  // Hanging up while the browser still asks for the microphone must not ring the other side.
  await ann.page.waitForTimeout(2700);
  await ann.page.evaluate(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => (await new Promise((r) => setTimeout(r, 1200)), real(c));
  });
  await ann.page.locator('button[aria-label^="Voice call"]').click();
  await ann.page.click('button[aria-label="End call"]');
  await ann.page.waitForTimeout(2000);
  const active = await call("GET", "/calls/active", null, bo.token);
  check("a call cancelled before it starts never rings", active.call === null, active);

  check("no script errors or blocked content", problems.length === 0, problems);
  console.log(`\nAll ${passed} checks passed.`);
} catch (e) {
  console.log(e.message, problems);
  if (process.env.SHOTS) for (const c of browser.contexts()) await c.pages()[0].screenshot({ path: `${process.env.SHOTS}/fail-${browser.contexts().indexOf(c)}.png` });
  process.exitCode = 1;
} finally {
  await browser.close();
}
