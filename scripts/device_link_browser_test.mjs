/**
 * Approving a new device by scanning a code, checked in real browsers. Each camera is a picture
 * of the other browser's screen, a little small and crooked, so the code is really read.
 *
 *   node scripts/device_link_browser_test.mjs [base_url]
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

const browser = await chromium.launch();
const problems = [];
const traffic = []; // everything browsers send
async function signUp(name) {
  const username = `${name}_${RUN}`;
  const r = await call("POST", "/auth/register", { email: `${username}@test.com`, password: "password123", username, display_name: name[0].toUpperCase() + name.slice(1) });
  return { username, token: r.token };
}
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
/** A new browser signed in as this person. `see(png)` puts a picture in front of its camera. */
async function browserOf(who, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, ...options });
  await context.addInitScript((t) => {
    localStorage.setItem("token", t);
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext("2d");
    let img = null;
    window.look = async (url) => {
      const next = new Image();
      next.src = url;
      await next.decode();
      img = next;
      await new Promise((r) => setTimeout(r, 200)); // until it's drawn
    };
    setInterval(() => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#6b6257";
      ctx.fillRect(0, 0, 1280, 720);
      if (!img) return;
      const h = 620;
      const w = (img.width / img.height) * h;
      ctx.translate(640, 360);
      ctx.rotate(0.07);
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
    }, 100);
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(10);
  }, who.token);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("console", (m) => /Content Security Policy|Refused to/.test(m.text()) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("request", (r) => traffic.push(`${r.url()} ${r.postData() || ""}`));
  const made = page.waitForResponse((r) => r.url().endsWith("/api/e2ee/devices") && r.request().method() === "POST");
  await page.goto(`${BASE}/messages`);
  await made;
  page.see = async (png) => page.evaluate((u) => window.look(u), `data:image/png;base64,${png.toString("base64")}`);
  return page;
}
const type = async (page, text) => {
  await page.fill(".composer-input", text);
  await page.click(".send-round"); // on a phone, Enter starts a new line
};
const sees = (page, text) => page.locator(".bubble", { hasText: text }).first().waitFor();
const button = (page, name) => page.getByRole("button", { name, exact: true });
/** A photo of the code on this screen. */
const photo = async (page) => {
  await page.locator("svg.qr path").waitFor({ state: "attached" });
  return page.locator(".modal").screenshot();
};
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, animations: "disabled" });

try {
  const [ann, bo] = await Promise.all(["ann", "bo"].map(signUp));
  const [phone, boPage] = await Promise.all([browserOf(ann, PHONE), browserOf(bo)]);
  const dm = await call("POST", "/conversations", { usernames: [bo.username] }, ann.token);
  await Promise.all([phone, boPage].map((p) => p.goto(`${BASE}/messages/${dm.id}`)));
  await type(phone, "The key is under the mat");
  await sees(boPage, "The key is under the mat");
  await phone.goto(`${BASE}/`);

  // ---- the new device shows the code
  const laptop = await browserOf(ann);
  await laptop.goto(`${BASE}/messages/${dm.id}`);
  await laptop.locator(".e2ee-failed").first().waitFor();
  check("a new device can't read older messages by itself", (await laptop.locator(".bubble", { hasText: "mat" }).count()) === 0);
  await button(laptop, "Use your other device").click();
  const code = await photo(laptop);
  await shot(laptop, "new-shows-code");
  await phone.locator(".link-prompt", { hasText: "wants to read your older messages" }).waitFor();
  check("the old device offers to scan, wherever it is in the app", true);
  await shot(phone, "old-prompt");
  await button(phone, "Scan code").click();
  await phone.locator(".qr-camera video").waitFor();
  await phone.waitForTimeout(800);
  check("nothing happens before a code is seen", (await phone.getByText("Approve this device?").count()) === 0);
  await phone.see(code);
  await phone.getByText("Approve this device?").waitFor();
  check("it reads the code and asks before giving anything", (await laptop.locator(".bubble", { hasText: "mat" }).count()) === 0);
  await shot(phone, "old-approves");
  await button(phone, "Approve").click();
  await sees(laptop, "The key is under the mat");
  check("once approved, older messages open on the new device", true);
  await laptop.reload();
  await sees(laptop, "The key is under the mat");
  check("and still do after a reload", true);
  await laptop.locator(".conv-row").first().waitFor();
  check("it stops asking", (await laptop.locator(".backup-nudge", { hasText: "older messages" }).count()) === 0);

  // ---- a code works once
  await phone.goto(`${BASE}/settings?s=sessions`);
  await button(phone, "Add a device").click();
  await phone.locator(".qr-camera video").waitFor();
  await phone.see(code);
  await phone.getByText("That code has expired").waitFor();
  check("a used code doesn't work again", true);
  await phone.getByRole("button", { name: "Close" }).click();

  // ---- the old device shows the code, with a backup going on
  await button(laptop, "Turn on message backup").click();
  await laptop.getByLabel("I've saved my code somewhere safe").check();
  await button(laptop, "Turn on backup").click();
  await laptop.getByText("Message backup is on").waitFor();
  const tablet = await browserOf(ann, PHONE);
  await button(tablet, "Use your other device").click();
  await tablet.locator(".qr-camera video").waitFor();
  await laptop.goto(`${BASE}/settings?s=sessions`);
  await button(laptop, "Add a device").click();
  const code2 = await photo(laptop);
  await shot(laptop, "old-shows-code");
  await tablet.see(code2);
  await tablet.getByText("Now approve this device on your other one").waitFor();
  await shot(tablet, "new-waits");
  await button(laptop, "Approve").click();
  await tablet.getByText("Your older messages can be read here now").waitFor();
  await tablet.goto(`${BASE}/messages/${dm.id}`);
  await sees(tablet, "The key is under the mat");
  check("it also works the other way round", true);
  await tablet.goto(`${BASE}/settings?s=sessions`);
  await tablet.getByText("This browser is included").waitFor();
  check("and the new device joins the backup without the code", true);
  await shot(tablet, "settings");

  // ---- saying no
  const other = await browserOf(ann);
  await button(other, "Use your other device").click();
  const code3 = await photo(other);
  await phone.locator(".link-prompt").waitFor();
  // Before the camera opens, or it reads the earlier code that's still in front of it.
  await phone.see(code3);
  await button(phone, "Scan code").click();
  await button(phone, "Don't approve").click();
  await other.getByText("That code has expired").waitFor();
  check("saying no ends it on the other side too", true);

  // ---- the phone's own camera app opens the address in the code
  await button(other, "Make a new code").click();
  await other.locator("svg.qr path").waitFor({ state: "attached" });
  await other.waitForTimeout(300);
  await phone.waitForTimeout(300);
  const code4 = await photo(other);
  // Read the address the way a camera app would, with this page's own reader.
  const { default: decodeQR } = await import(new URL("../web/node_modules/qr/decode.js", import.meta.url));
  const address = decodeQR(await pixels(code4));
  check("the code is an address on this site", address.startsWith(`${BASE}/link-device#new.`), address);
  await phone.goto(address);
  await phone.getByText("Approve this device?").waitFor();
  check("which opens the same question, and leaves the address bar", !(await phone.evaluate(() => location.href)).includes("#"));
  await button(phone, "Approve").click();
  await other.getByText("Your older messages can be read here now").waitFor();
  check("and works", true);

  // ---- a server that tries to cheat
  const cheated = await browserOf(ann);
  await cheated.route("**/api/e2ee/links/*", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    const res = await r.fetch();
    const l = await res.json();
    // Its own sealed keys in place of the real ones.
    return r.fulfill({ response: res, json: l.sealed ? { ...l, sealed: Buffer.from("made up by the server".repeat(8)).toString("base64") } : l });
  });
  await button(cheated, "Use your other device").click();
  const code5 = await photo(cheated);
  await phone.goto(`${BASE}/settings?s=sessions`);
  await button(phone, "Add a device").click();
  await phone.locator(".qr-camera video").waitFor();
  await phone.see(code5);
  await button(phone, "Approve").click();
  await cheated.getByText("couldn't be verified").waitFor();
  check("keys the server made up are refused", true);

  // ---- someone else's code
  const boNew = await browserOf(bo);
  await button(boNew, "Use your other device").click();
  const code6 = await photo(boNew);
  await phone.reload();
  await button(phone, "Add a device").click();
  await phone.locator(".qr-camera video").waitFor();
  await phone.see(code6);
  await phone.getByText("That code has expired").waitFor();
  check("a code from another account does nothing", true);

  const secret = address.split(".").pop();
  check("the code's secret never went to the server", traffic.length > 50 && !traffic.some((t) => t.includes(secret) || t.includes(secret.slice(0, 40))));
  check("no script errors or blocked content", problems.length === 0, problems);
  console.log(`\nAll ${passed} checks passed.`);
} catch (e) {
  console.log(e.message, problems);
  if (process.env.SHOTS) for (const [i, c] of browser.contexts().entries()) await c.pages()[0]?.screenshot({ path: `${process.env.SHOTS}/fail-${i}.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}

/** Turns a PNG into pixels with a browser, so the test needs no image library. */
async function pixels(png) {
  const page = await browser.newPage();
  const r = await page.evaluate(async (u) => {
    const img = new Image();
    img.src = u;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const x = c.getContext("2d");
    x.drawImage(img, 0, 0);
    return { width: c.width, height: c.height, data: [...x.getImageData(0, 0, c.width, c.height).data] };
  }, `data:image/png;base64,${png.toString("base64")}`);
  await page.close();
  return { ...r, data: Uint8ClampedArray.from(r.data) };
}
