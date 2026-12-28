/**
 * Message backup and message search, checked in real browsers: someone moves to a new browser,
 * restores their messages with a recovery code, and searches them.
 *
 *   node scripts/key_backup_browser_test.mjs [base_url]
 *
 * Needs Playwright with Chromium and the stack in DEV_MODE. Set SHOTS to a folder to save
 * screenshots.
 */
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const sodium = createRequire(new URL("../web/package.json", import.meta.url))("libsodium-wrappers");
await sodium.ready;
const b64 = (bytes) => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
const unb64 = (text) => sodium.from_base64(text, sodium.base64_variants.ORIGINAL);

const BASE = (process.argv[2] || "http://localhost:8080").replace(/\/$/, "");
// The API itself, past the limits nginx has for one address: all the browsers here share it.
const API = (process.env.E2E_API_URL || process.argv[2] || "http://localhost:8000").replace(/\/$/, "");
const RUN = Math.random().toString(36).slice(2, 8);
let passed = 0;
const check = (name, ok, detail) => {
  if (!ok) throw new Error(`FAIL ${name} ${JSON.stringify(detail ?? "").slice(0, 500)}`);
  passed++;
  console.log(`ok    ${name}`);
};
async function call(method, path, body, token) {
  const r = await fetch(`${API}/api${path}`, { method, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  if (r.status === 429) {
    // nginx's per-address limit; wait for it to refill
    await new Promise((done) => setTimeout(done, 300));
    return call(method, path, body, token);
  }
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}

/** Another device of this person that seals many messages quickly, the way apps from before group chats did. */
async function sender(p, conv) {
  const pair = sodium.crypto_box_keypair();
  const device = await call("POST", "/e2ee/devices", { public_key: b64(pair.publicKey), label: "Sender" }, p.token);
  const { members } = await call("GET", `/conversations/${conv}/keys`, null, p.token);
  return async (body) => {
    const plain = sodium.from_string(JSON.stringify({ c: conv, body }));
    const envelopes = members.flatMap((m) => m.devices).map((d) => {
      const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
      return { device_id: d.id, nonce: b64(nonce), ciphertext: b64(sodium.crypto_box_easy(plain, nonce, unb64(d.public_key), pair.privateKey)) };
    });
    const r = await call("POST", `/conversations/${conv}/messages`, { kind: "text", body: "", sender_device: device.id, envelopes }, p.token);
    if (r.status !== 200) throw new Error(`Sending "${body}" answered ${r.status}: ${r.error}`);
  };
}

const browser = await chromium.launch();
const problems = [];
const uploads = []; // everything browsers send, to look for the code in
async function signUp(name) {
  const username = `${name}_${RUN}`;
  const r = await call("POST", "/auth/register", { email: `${username}@test.com`, password: "password123", username, display_name: name[0].toUpperCase() + name.slice(1) });
  return { username, token: r.token };
}
/** A new browser signed in as this person. */
async function browserOf(who, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: process.env.SHOTS ? 2 : 1, ...options });
  await context.addInitScript((t) => localStorage.setItem("token", t), who.token);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("console", (m) => /Content Security Policy|Refused to/.test(m.text()) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("request", (r) => uploads.push(`${r.url()} ${r.postData() || ""}`));
  const made = page.waitForResponse((r) => r.url().endsWith("/api/e2ee/devices") && r.request().method() === "POST");
  await page.goto(`${BASE}/messages`);
  await made;
  return page;
}
const type = async (page, text) => {
  await page.fill(".composer-input", text);
  await page.press(".composer-input", "Enter");
};
const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const sees = (page, text) => bubble(page, text).waitFor();
const onScreen = (page, text) => page.waitForFunction((t) => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.includes(t) && b.getBoundingClientRect().top > 60 && b.getBoundingClientRect().bottom < innerHeight), text);
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, animations: "disabled" });
const nudge = (page) => page.locator(".backup-nudge");

try {
  const [ann, bo] = await Promise.all(["ann", "bo"].map(signUp));
  const [annOld, boPage] = await Promise.all([browserOf(ann), browserOf(bo)]);
  const dm = await call("POST", "/conversations", { usernames: [bo.username] }, ann.token);
  await Promise.all([annOld, boPage].map((p) => p.goto(`${BASE}/messages/${dm.id}`)));
  await annOld.locator(".e2ee-note.on").waitFor();
  await type(annOld, "The café is behind the old mill");
  await sees(boPage, "behind the old mill");
  await type(boPage, "Bring the green umbrella");
  await sees(annOld, "green umbrella");
  // A shared post and a reaction are sealed too, so a new browser needs the backup for them as well.
  const rye = await call("POST", "/posts", { kind: "text", caption: "Rye bread, day three", media_ids: [] }, ann.token);
  await boPage.goto(`${BASE}/p/${rye.id}`);
  await boPage.getByRole("button", { name: "Share", exact: true }).first().click();
  await boPage.locator(".share-person", { hasText: "Ann" }).click();
  await boPage.locator(".share-send").click();
  await annOld.locator(".shared-post", { hasText: "day three" }).waitFor();
  await boPage.goto(`${BASE}/messages/${dm.id}`);
  await bubble(boPage, "behind the old mill").dblclick();
  await annOld.locator(".reaction-chip", { hasText: "❤️" }).waitFor();

  // ---- turning it on
  await nudge(annOld).getByRole("button", { name: "Turn on message backup" }).click();
  const codeBox = annOld.locator(".backup-code");
  await annOld.waitForFunction(() => document.querySelector(".backup-code")?.textContent.length > 20);
  const code = await codeBox.innerText();
  check("a recovery code is shown", /^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/.test(code), code);
  const turnOn = annOld.getByRole("button", { name: "Turn on backup" });
  check("it asks you to save the code first", await turnOn.isDisabled());
  await shot(annOld, "recovery-code");
  const file = annOld.waitForEvent("download");
  await annOld.getByRole("button", { name: "Save as file" }).click();
  check("the code can be saved as a file", (await file).suggestedFilename() === "human-recovery-code.txt");
  await annOld.getByText("I've saved my code").click();
  await turnOn.click();
  await turnOn.waitFor({ state: "detached" });
  await nudge(annOld).waitFor({ state: "detached" });
  let { backup } = await call("GET", "/e2ee/backup", null, ann.token);
  check("the backup holds this browser's key", backup.keys.length === 1, backup);

  // ---- a new browser
  const annNew = await browserOf(ann);
  await annNew.goto(`${BASE}/messages/${dm.id}`);
  await annNew.locator(".e2ee-failed").first().waitFor();
  check("a new browser can't read older messages", !(await annNew.locator(".thread").innerText()).includes("umbrella"));
  check("or see which post was shared, or the reaction", (await annNew.locator(".shared-post, .reaction-chip").count()) === 0);
  await annNew.getByPlaceholder("Search chats and messages").fill("umbrella");
  await annNew.locator(".hits-missing", { hasText: "2 messages" }).waitFor();
  check("search says which ones it can't look in", (await annNew.locator(".hit").count()) === 0);
  await annNew.getByPlaceholder("Search chats and messages").fill("");
  await shot(annNew, "new-browser");
  await nudge(annNew).getByRole("button", { name: "Enter your recovery code" }).click();
  const restore = async (page, text) => {
    await page.locator(".backup-input").fill(text);
    await page.getByRole("button", { name: "Restore messages" }).click();
  };
  const last = code.at(-6);
  await restore(annNew, code.slice(0, -6) + (last === "A" ? "B" : "A") + code.slice(-5));
  await annNew.locator(".modal .error", { hasText: "typo" }).waitFor();
  check("a typo is caught", true);
  await restore(annNew, code.slice(5));
  await annNew.locator(".modal .error", { hasText: "has 24" }).waitFor();
  check("a cut-off code too", true);
  await shot(annNew, "enter-code");
  const annTab = await annNew.context().newPage();
  await annTab.goto(`${BASE}/messages/${dm.id}`);
  await annTab.locator(".e2ee-failed").first().waitFor();
  await restore(annNew, ` ${code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l")} `);
  await Promise.all([sees(annNew, "behind the old mill"), sees(annNew, "green umbrella")]);
  await sees(annTab, "green umbrella");
  check("another tab that was open can read them too", (await annTab.locator(".e2ee-failed").count()) === 0);
  await annTab.close();
  await Promise.all([annNew.locator(".shared-post", { hasText: "day three" }).waitFor(), annNew.locator(".reaction-chip", { hasText: "❤️" }).waitFor()]);
  check("and so do the shared post and the reaction", true);
  check("with the code, older messages open without a reload", (await annNew.locator(".e2ee-failed").count()) === 0);
  await shot(annNew, "restored");
  await annNew.reload();
  await sees(annNew, "green umbrella");
  check("and still do after a reload", true);
  ({ backup } = await call("GET", "/e2ee/backup", null, ann.token));
  check("the new browser joined the backup", backup.keys.length === 2, backup);
  await type(annNew, "Got my new phone");
  await Promise.all([sees(boPage, "Got my new phone"), sees(annOld, "Got my new phone")]);
  check("and sends messages as usual", true);
  const plain = code.replaceAll("-", "");
  check("the code never left the browser", !uploads.some((u) => u.replaceAll("-", "").toUpperCase().includes(plain)));

  // ---- a server that lies
  const forged = Buffer.alloc(200, 7).toString("base64");
  const annThird = await browserOf(ann);
  const names = (await call("GET", "/e2ee/devices", null, ann.token)).items.map((d) => d.id);
  await annThird.route("**/api/e2ee/backup", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    const real = await (await r.fetch()).json();
    // One entry swapped for another device's, one made up.
    const [one, two] = real.backup.keys;
    r.fulfill({ json: { backup: { ...real.backup, keys: [{ ...one, device_id: two.device_id }, { device_id: names[2], sealed: forged, mac: Buffer.alloc(32, 1).toString("base64") }] } } });
  });
  await nudge(annThird).getByRole("button", { name: "Enter your recovery code" }).click();
  await restore(annThird, code);
  await annThird.locator(".modal").waitFor({ state: "detached" });
  await annThird.goto(`${BASE}/messages/${dm.id}`);
  await annThird.locator(".e2ee-failed").first().waitFor();
  check("keys the server swapped or made up are ignored", !(await annThird.locator(".thread").innerText()).includes("umbrella"));
  await annThird.context().close();

  // ---- a new code
  await annNew.goto(`${BASE}/settings?s=sessions`);
  await annNew.locator(".backup-row", { hasText: "This browser is included" }).waitFor();
  await annNew.locator("#set-backup").scrollIntoViewIfNeeded();
  await shot(annNew, "settings-backup");
  await annNew.getByRole("button", { name: "New code" }).click();
  await annNew.getByRole("button", { name: "Make a new code" }).click();
  await annNew.waitForFunction(() => document.querySelector(".backup-code")?.textContent.length > 20);
  const code2 = await annNew.locator(".backup-code").innerText();
  await annNew.getByText("I've saved my code").click();
  await annNew.getByRole("button", { name: "Turn on backup" }).click();
  await nudge(annOld).getByRole("button", { name: "Enter your recovery code" }).waitFor();
  check("your other browser asks for the new code by itself", code2 !== code);
  const phone = await browserOf(ann, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await nudge(phone).getByRole("button", { name: "Enter your recovery code" }).click();
  await restore(phone, code);
  await phone.locator(".modal .error", { hasText: "newest" }).waitFor();
  check("the old code stops working", true);
  await restore(phone, code2);
  await phone.locator(".modal").waitFor({ state: "detached" });
  await phone.goto(`${BASE}/messages/${dm.id}`);
  await sees(phone, "behind the old mill");
  check("the new one opens everything, including the first browser's messages", true);

  // ---- a browser whose key was removed elsewhere
  const oldest = (await call("GET", "/e2ee/devices", null, ann.token)).items[0];
  await call("DELETE", `/e2ee/devices/${oldest.id}`, null, ann.token);
  await annOld.reload();
  await sees(annOld, "green umbrella");
  check("a browser whose key was removed keeps the messages it had", (await annOld.locator(".e2ee-failed").count()) === 0);

  // ---- search
  const boSends = await sender(bo, dm.id);
  for (let i = 0; i < 420; i++) await boSends(`filler ${i}`);
  await annNew.waitForTimeout(4000); // let the per-address limit refill
  // The live connection stays away until a message has been missed.
  let connect;
  const away = new Promise((done) => (connect = done));
  await annNew.route("**/api/ws/ticket", async (route) => {
    await away;
    await route.continue();
  });
  await annNew.goto(`${BASE}/messages`);
  const box = annNew.getByPlaceholder("Search chats and messages");
  // Encrypted text sent earlier can hold any four letters by chance, so only what's sent from here on counts.
  const before = uploads.length;
  await box.fill("CAFE mill");
  const hit = annNew.locator(".hit");
  await hit.first().waitFor();
  check("search finds an old encrypted message, ignoring accents and case", (await hit.count()) === 1 && (await hit.locator("mark").allInnerTexts()).join() === "café,mill", await hit.allInnerTexts());
  check("what you search for isn't sent", !uploads.slice(before).some((u) => /mill/i.test(u)), uploads.slice(before).filter((u) => /mill/i.test(u)));
  await shot(annNew, "search");
  await hit.click();
  await onScreen(annNew, "behind the old mill");
  check("opening it shows it in the chat", (await bubble(annNew, "filler 419").count()) === 0);
  await shot(annNew, "opened-at-message");
  await boSends("sent while reading back");
  connect();
  await annNew.locator(".jump-latest", { hasText: /^1 new$/ }).waitFor();
  check("a message missed without a connection is counted when it returns", true);
  check("a new message doesn't cut into the old part", (await bubble(annNew, "sent while reading back").count()) === 0);
  await boSends("and one more");
  await annNew.locator(".jump-latest", { hasText: /^2 new$/ }).waitFor();
  check("and so is one that arrives live, once each", true);
  for (let i = 0; i < 40 && !(await bubble(annNew, "sent while reading back").count()); i++) {
    await annNew.locator(".thread-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await annNew.waitForTimeout(150);
  }
  const fillers = (await annNew.locator(".bubble", { hasText: /^filler/ }).allInnerTexts()).map((x) => Number(x.match(/\d+/)[0]));
  check("scrolling down loads everything in between, in order", fillers.length === 420 && fillers.every((n, i) => n === i) && (await bubble(annNew, "sent while reading back").count()) === 1, fillers.join());
  await hit.click();
  await onScreen(annNew, "behind the old mill");
  check("the same result opens again", true);

  // in one chat, on a phone, from the details
  await phone.goto(`${BASE}/messages/${dm.id}`);
  await phone.locator('.thread-head button[aria-label="Chat details"]').first().click();
  await phone.locator(".info-action", { hasText: "Search" }).click();
  await phone.getByPlaceholder("Search messages").fill("umbrella");
  await phone.locator(".hit").first().waitFor();
  await shot(phone, "phone-chat-search");
  await phone.locator(".hit").first().click();
  await onScreen(phone, "green umbrella");
  check("search in one chat, on a phone", true);
  await phone.fill(".composer-input", "Replying from way back");
  await phone.click(".send-round");
  await onScreen(phone, "Replying from way back");
  check("sending from an old part goes to the newest messages", (await bubble(phone, "filler 419").count()) === 1);

  // new and unsent messages, while results are on screen
  await boPage.reload();
  await box.waitFor();
  await box.fill("lighthouse");
  await annNew.locator(".hits-foot", { hasText: "No messages match" }).waitFor();
  await type(boPage, "Meet at the lighthouse");
  await annNew.locator(".hit", { hasText: "lighthouse" }).waitFor();
  check("a message that just arrived shows up in the results", true);
  const newest = (await call("GET", `/conversations/${dm.id}/messages`, null, bo.token)).items[0];
  await call("DELETE", `/messages/${newest.id}`, null, bo.token);
  await annNew.locator(".hit").waitFor({ state: "detached" });
  check("and goes away when it's unsent", true);

  // ---- turning it off
  await annNew.goto(`${BASE}/settings?s=sessions`);
  await annNew.locator(".backup-row").getByRole("button", { name: "Turn off" }).click();
  await annNew.locator(".dialog").getByRole("button", { name: "Turn off" }).click();
  await annNew.locator(".backup-row").getByRole("button", { name: "Turn on" }).waitFor();
  check("the backup can be turned off", (await call("GET", "/e2ee/backup", null, ann.token)).backup === null);

  check("no script errors or blocked content", problems.length === 0, problems);
  console.log(`\nAll ${passed} checks passed.`);
} catch (e) {
  console.log(e.message, problems);
  if (process.env.SHOTS) for (const [i, c] of browser.contexts().entries()) await c.pages()[0].screenshot({ path: `${process.env.SHOTS}/fail-${i}.png` });
  process.exitCode = 1;
} finally {
  await browser.close();
}
