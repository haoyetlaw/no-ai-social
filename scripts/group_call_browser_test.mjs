/**
 * Group calls, checked in real browsers: four people in one call, with sound and picture going
 * between each two of them.
 *
 *   node scripts/group_call_browser_test.mjs [base_url]
 *
 * Needs Playwright with Chromium and the stack in DEV_MODE. Set SHOTS to a folder to save
 * screenshots.
 */
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.argv[2] || "http://localhost:8080").replace(/\/$/, "");
// The API itself, past the limits nginx has for one address: all the browsers here share it.
const API = (process.env.E2E_API_URL || process.argv[2] || "http://localhost:8000").replace(/\/$/, "");
const RUN = Math.random().toString(36).slice(2, 8);
let passed = 0;
const check = (name, ok, detail) => {
  if (!ok) throw new Error(`FAIL ${name} ${JSON.stringify(detail ?? "").slice(0, 600)}`);
  passed++;
  console.log(`ok    ${name}`);
};
async function call(method, path, body, token) {
  const r = await fetch(`${API}/api${path}`, { method, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}

const browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
const problems = [];
const sent = []; // every signal the server relayed
async function person(name, options = {}) {
  const username = `${name}_${RUN}`;
  const r = await call("POST", "/auth/register", { email: `${username}@test.com`, password: "password123", username, display_name: name[0].toUpperCase() + name.slice(1) });
  return { name, username, token: r.token, ...(await tab({ name, token: r.token }, options)) };
}
async function tab({ name, token }, options = {}) {
  const context = await browser.newContext({ permissions: ["microphone", "camera"], viewport: { width: 1280, height: 820 }, deviceScaleFactor: process.env.SHOTS ? 2 : 1, ...options });
  await context.addInitScript((t) => {
    localStorage.setItem("token", t);
    // Keep the connections, to look at what really goes through them.
    window.pcs = [];
    const Real = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Real {
      constructor(...a) {
        super(...a);
        window.pcs.push(this);
      }
    };
  }, token);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("console", (m) => /Content Security Policy|Refused to/.test(m.text()) && problems.push(`${name}: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  // 429 is nginx's limit per address, which all these browsers share. The app tries again.
  page.on("response", (r) => r.status() >= 400 && r.status() !== 429 && /group-call/.test(r.url()) && problems.push(`${name}: ${r.status()} ${r.url()}`));
  page.on("request", (r) => r.url().endsWith("/signal") && sent.push(r.postData()));
  const made = page.waitForResponse((r) => r.url().endsWith("/api/e2ee/devices") && r.request().method() === "POST");
  await page.goto(`${BASE}/messages`);
  await made;
  return { context, page };
}
const shot = (p, name) => process.env.SHOTS && p.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
const tile = (p, who) => p.page.locator(`.call-tile[data-user="${who.username}"]`);
/** This person sees that many others, connected, with moving pictures from those with a camera. */
const connectedTo = (p, n, videos = n) =>
  p.page.waitForFunction(
    ([n, videos]) => {
      const others = [...document.querySelectorAll(".call-tile")].slice(0, -1);
      const playing = others.filter((t) => t.querySelector("video")?.videoWidth > 0).length;
      return others.length === n && !document.querySelector(".call-tile-status") && playing === videos;
    },
    [n, videos],
    { timeout: 25_000 }
  );
/** Audio bytes arriving on every open connection, measured over a second. */
const hears = (p) =>
  p.page.evaluate(async () => {
    const read = () => Promise.all(window.pcs.filter((c) => c.connectionState === "connected").map(async (c) => [...(await c.getStats()).values()].filter((s) => s.type === "inbound-rtp" && s.kind === "audio").reduce((n, s) => n + s.bytesReceived, 0)));
    const a = await read();
    await new Promise((r) => setTimeout(r, 1000));
    const b = await read();
    return b.map((x, i) => x - a[i]);
  });
const click = (p, label) => p.page.click(`button[aria-label="${label}"]`);

try {
  const [ann, bo, cy, di] = await Promise.all([person("ann"), person("bo"), person("cy", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }), person("di")]);
  const all = [ann, bo, cy, di];
  const group = await call("POST", "/conversations", { usernames: [bo.username, cy.username, di.username], title: "Weekend trip" }, ann.token);
  await Promise.all([ann, bo].map((p) => p.page.goto(`${BASE}/messages/${group.id}`)));

  // ---- starting and ringing
  await click(ann, "Video call the group");
  await ann.page.getByText("This rings 3 people").waitFor();
  check("starting a group call asks first", (await call("GET", `/conversations/${group.id}/group-call`, null, ann.token)).call === null);
  await ann.page.getByRole("button", { name: "Call", exact: true }).click();
  await Promise.all([bo, cy, di].map((p) => p.page.locator(".call-ring", { hasText: "Weekend trip" }).waitFor()));
  check("everyone's app rings, wherever they are in it", true);
  await bo.page.locator(".group-call-banner", { hasText: "Ann is in it" }).waitFor();
  await shot(cy, "ring-phone");
  await shot(bo, "ring");
  await click(bo, "Join");
  await Promise.all([connectedTo(ann, 1), connectedTo(bo, 1)]);
  check("two people see each other", true);
  await click(cy, "Join without camera");
  await Promise.all([connectedTo(ann, 2, 1), connectedTo(bo, 2, 1), connectedTo(cy, 2, 2)]);
  check("a third joins without a camera", true);
  await click(di, "Decline");
  await di.page.locator(".call-ring").waitFor({ state: "detached" });
  await di.page.goto(`${BASE}/messages/${group.id}`);
  await di.page.locator(".group-call-banner").getByRole("button", { name: "Join", exact: true }).click();
  await Promise.all([connectedTo(ann, 3, 2), connectedTo(bo, 3, 2), connectedTo(cy, 3, 3), connectedTo(di, 3, 2)]);
  check("someone who declined can still join from the chat", true);
  const sound = await Promise.all(all.map(hears));
  check("everyone hears everyone", sound.every((s) => s.length === 3 && s.every((n) => n > 500)), sound);
  await Promise.all(all.map((p) => p.page.locator(".group-call-seal", { hasText: "End-to-end encrypted" }).waitFor()));
  check("and it's end-to-end encrypted for each of them", sent.length > 12 && !sent.some((x) => /fingerprint|"sdp"/.test(x)), sent.find((x) => /fingerprint|"sdp"/.test(x)));
  await ann.page.locator(".call-tile.speaking").first().waitFor();
  check("whoever makes a sound lights up", true);
  await shot(ann, "four-people");
  await shot(cy, "four-people-phone");

  // ---- microphone and camera
  await click(bo, "Mute");
  await tile(ann, bo).locator('[aria-label="Muted"]').waitFor();
  check("others see that someone muted", true);
  await click(cy, "Turn camera on");
  await Promise.all([connectedTo(ann, 3, 3), connectedTo(bo, 3, 3), connectedTo(di, 3, 3)]);
  check("a camera can be turned on during the call", true);
  await click(cy, "Turn camera off");
  await Promise.all([connectedTo(ann, 3, 2), connectedTo(bo, 3, 2)]);
  check("and off again", await cy.page.evaluate(() => !document.querySelector(".call-tile:last-child video")));

  // ---- what a phone missed while it had no connection
  let socket;
  await di.page.routeWebSocket(/api\/ws/, (ws) => { socket = ws; ws.connectToServer(); });
  await click(di, "Leave call");
  await di.page.reload();
  await di.page.locator(".group-call-banner").getByRole("button", { name: "Join", exact: true }).click();
  await connectedTo(di, 3, 2);
  await di.page.route("**/ws/ticket", (r) => r.abort());
  await socket.close();
  await click(bo, "Unmute");
  await click(cy, "Mute");
  await tile(ann, cy).locator('[aria-label="Muted"]').waitFor();
  check("news doesn't arrive without a live connection", (await tile(di, bo).locator('[aria-label="Muted"]').count()) === 1);
  await ann.page.waitForTimeout(10_000);
  const still = [await tile(ann, di).count(), await hears(di)];
  check("without it for a while, you're still in the call", still[0] === 1 && still[1].length === 3, still);
  await di.page.unroute("**/ws/ticket");
  await tile(di, cy).locator('[aria-label="Muted"]').waitFor();
  check("and is caught up on when it returns, with the call still going", (await tile(di, bo).locator('[aria-label="Muted"]').count()) === 0 && (await hears(di)).length === 3);

  // ---- moving, leaving, closing a tab
  const bo2 = await tab(bo);
  await bo2.page.goto(`${BASE}/messages/${group.id}`);
  // The first offers get lost on the way, though the server says they went out.
  let lost = 0;
  await bo2.page.route("**/signal", (r) => (++lost <= 6 ? r.fulfill({ json: { ok: true } }) : r.continue()));
  await bo2.page.getByRole("button", { name: "Move here" }).click();
  await bo.page.locator(".call-status", { hasText: "You joined on another device" }).waitFor();
  await Promise.all([connectedTo(ann, 3, 2), connectedTo({ page: bo2.page }, 3, 2)]);
  check("the call moves to another device, even when its first offers get lost", lost > 6, lost);
  await click(ann, "Leave call");
  await Promise.all([connectedTo(cy, 2, 2), connectedTo(di, 2, 1)]);
  check("the call goes on when its starter leaves", true);
  await ann.page.locator(".group-call-banner").waitFor();
  // Chrome gives a closing tab half a second, so one that's busy never says that it leaves.
  bo2.page.evaluate(() => { const end = Date.now() + 4000; while (Date.now() < end); }).catch(() => {});
  await bo2.page.close({ runBeforeUnload: true });
  await connectedTo(di, 1, 0);
  check("a tab that's gone without a word is out of the call soon", true);
  await bo.page.locator(".group-call-banner").getByRole("button", { name: "Join", exact: true }).click();
  await connectedTo(di, 2, 1);
  await bo.page.close({ runBeforeUnload: true });
  await connectedTo(di, 1, 0);
  check("so is one that closes normally", true);
  await click(cy, "Shrink");
  await shot(cy, "small-phone");
  await call("DELETE", `/conversations/${group.id}/members/${cy.username}`, null, ann.token);
  await cy.page.locator(".call-status", { hasText: "You're no longer in this group" }).waitFor();
  check("someone removed from the group is out of the call", true);
  await di.page.getByText("Waiting for others to join").or(di.page.locator('.call-grid[data-count="1"]')).first().waitFor();
  await click(di, "Leave call");
  await ann.page.locator(".call-log.group", { hasText: "Group video call · 4 people" }).waitFor();
  await ann.page.locator(".group-call-banner").waitFor({ state: "detached" });
  check("the chat shows the call when it's over", true);
  await shot(ann, "log");
  check("cameras and microphones are off after the call", (await Promise.all([ann, di].map((p) => p.page.evaluate(() => window.pcs.every((c) => c.connectionState === "closed"))))).every(Boolean));

  // ---- one-to-one calls still work, with several devices each
  const dm = await call("POST", "/conversations", { usernames: [di.username] }, ann.token);
  await tab(ann);
  await tab(di);
  await Promise.all([ann, di].map((p) => p.page.goto(`${BASE}/messages/${dm.id}`)));
  await ann.page.locator('button[aria-label^="Video call"]').click();
  await di.page.click('button[aria-label="Answer"]');
  for (const p of [ann, di]) await p.page.locator(".call-seal", { hasText: "End-to-end encrypted" }).waitFor({ timeout: 20_000 });
  check("a one-to-one call connects when both have more than one device", true);
  await click(di, "End call");

  check("no script errors, failed requests or blocked content", problems.length === 0, problems);
  console.log(`\nAll ${passed} checks passed.`);
} catch (e) {
  console.log(e.message, problems);
  if (process.env.SHOTS) for (const [i, c] of browser.contexts().entries()) await c.pages()[0]?.screenshot({ path: `${process.env.SHOTS}/fail-${i}.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
