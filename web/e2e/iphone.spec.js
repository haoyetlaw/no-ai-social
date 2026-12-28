import { devices } from "@playwright/test";
import { expect, signUp, test } from "./support.js";

// Human on an iPhone, in Safari and from the Home Screen. Runs in WebKit, Safari's engine, and with
// an iPhone's screen and name in Chrome. Neither has a real iPhone's keyboard, status bar or push
// service, so those are played here.
const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices["iPhone 15"];
test.use({ contextOptions: { serviceWorkers: "allow", viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } });

/** Before the page starts: opened from the Home Screen. */
const fromHomeScreen = (page) => page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));

const size = async (request, path) => {
  const res = await request.get(path);
  expect(res.status(), path).toBe(200);
  const png = await res.body();
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};

test("the icon and every launch screen are there, in the right size", async ({ page, request }) => {
  await page.goto("/");
  expect(await size(request, await page.locator('link[rel="apple-touch-icon"]').getAttribute("href"))).toEqual([180, 180]);
  const manifest = await (await request.get(await page.locator('link[rel="manifest"]').getAttribute("href"))).json();
  expect(manifest.display).toBe("standalone");
  for (const i of manifest.icons) expect((await size(request, i.src)).join("x")).toBe(i.sizes);
  const screens = await page.locator('link[rel="apple-touch-startup-image"]').evaluateAll((all) => all.map((l) => [l.media, l.getAttribute("href")]));
  expect(new Set(screens.map(([media]) => media)).size).toBe(60);
  for (const [media, href] of screens) {
    const [w, h, scale] = ["device-width: ", "device-height: ", "pixel-ratio: "].map((k) => Number(media.split(k)[1].match(/\d+/)[0]));
    const want = [w * scale, h * scale];
    expect(await size(request, href), href).toEqual(media.includes("landscape") ? want.reverse() : want);
  }
});

test("the page reaches the edges of the screen", async ({ visit }) => {
  const page = await visit();
  await page.goto("/");
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute("content", /viewport-fit=cover/);
});

test("Safari offers to install from the second visit, until told not now", async ({ visit }) => {
  const page = await visit(await signUp("ines"));
  const hint = page.getByRole("complementary", { name: "Install Human" });
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(hint).toBeHidden();
  await page.evaluate(() => sessionStorage.removeItem("human.visit"));
  await page.reload();
  await hint.getByRole("button", { name: "Show me how" }).tap();
  const steps = page.getByRole("dialog", { name: "Put Human on your Home Screen" });
  await expect(steps).toContainText("Add to Home Screen");
  await steps.getByRole("button", { name: "Close" }).tap();
  await hint.getByRole("button", { name: "Not now" }).tap();
  await expect(hint).toBeHidden();
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(hint).toBeHidden();
});

test("the Home Screen app has its own way back and no install card", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await ada.words("Back in a minute");
  const page = await visit(ada);
  await fromHomeScreen(page);
  await page.goto("/");
  await expect(page.locator("article", { hasText: "Back in a minute" })).toBeVisible();
  const back = page.getByRole("button", { name: "Back", exact: true });
  await expect(back).toBeHidden();
  await page.getByRole("banner").getByRole("link", { name: "Settings" }).tap();
  await back.tap();
  await expect(page).toHaveURL(/\/$/);
  // Opened straight from a notification, there's nothing to go back to: Home it is.
  await page.goto(`/p/${post.id}`);
  await expect(page.getByRole("article").getByText("Back in a minute")).toBeVisible();
  await expect(back).toHaveCount(1);
  await back.tap();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("complementary", { name: "Install Human" })).toBeHidden();
});

test("the keyboard doesn't cover the message box", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const page = await visit(ada);
  // An iPhone's keyboard leaves the page as tall as it was, and slides it up behind itself.
  await page.addInitScript(() => {
    const seen = new EventTarget();
    Object.assign(seen, { height: innerHeight, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: seen });
    window.keyboard = (covers, offsetTop) => {
      Object.assign(seen, { height: innerHeight - covers, offsetTop });
      seen.dispatchEvent(new Event("resize"));
    };
  });
  await page.goto(`/messages/${chat.id}`);
  const box = page.locator(".composer-input");
  await box.tap();
  await page.evaluate(() => window.keyboard(336, 120));
  const at = () => box.evaluate((el) => el.getBoundingClientRect().bottom);
  const seen = await page.evaluate(() => window.visualViewport.offsetTop + window.visualViewport.height);
  await expect.poll(at).toBeLessThanOrEqual(seen);
  // Right above it, with no gap where the tab bar was.
  expect(await at()).toBeGreaterThan(seen - 40);
  await expect(page.locator(".thread-head")).toBeVisible();
  await page.evaluate(() => window.keyboard(0, 0));
  await expect(page.getByRole("navigation", { name: "Main" })).toBeInViewport({ ratio: 1 });
});

test("typing never makes Safari zoom in", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const page = await visit(ada);
  for (const path of ["/search", "/explore", `/messages/${chat.id}`, "/settings?s=profile", "/settings?s=account", "/support/new"]) {
    await page.goto(path);
    await expect(page.locator("main input, main textarea, main select").first()).toBeAttached();
    const small = await page.locator("input, textarea, select").evaluateAll((all) => all.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.outerHTML.slice(0, 120)));
    expect(small, path).toEqual([]);
  }
});

test.describe("with a service worker", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Playwright can only cut the connection and send pushes in Chrome");

  test("says so when there's no connection, and comes back by itself", async ({ visit }) => {
    const page = await visit();
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.context().setOffline(true);
    await page.goto("/explore");
    await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
    expect(await page.locator("img").evaluate((img) => img.naturalWidth)).toBe(180);
    await page.context().setOffline(false);
    await expect(page).toHaveTitle(/Explore/);
  });

  test("a push shows a notification, unless Human is on screen", async ({ visit, problems }) => {
    const nia = await signUp("nia");
    const page = await visit(nia);
    await page.context().grantPermissions(["notifications"]);
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cdp = await page.context().newCDPSession(page);
    let registrationId;
    cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => { registrationId ||= e.registrations[0]?.registrationId; });
    await cdp.send("ServiceWorker.enable");
    await expect.poll(() => registrationId).toBeTruthy();
    const { origin } = new URL(page.url());
    const push = (data) => cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: JSON.stringify(data) });
    const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body, n.tag, n.data.url]));
    const chat = { title: "@bo", body: "Sent you a message", url: "/activity", tag: "chat-1" };
    // Whether the page is on screen is up to the browser; here every page always is, so ask as if not.
    await push(chat);
    await page.waitForTimeout(500);
    expect(await shown()).toEqual([]);
    const [worker] = page.context().serviceWorkers();
    // Chrome can lose a notification when it's asked for the list while putting that one up, so the
    // list is only asked for once it's there.
    await worker.evaluate(() => {
      self.clients.matchAll = async () => [];
      const { registration } = self;
      const put = registration.showNotification.bind(registration);
      self.putUp = 0;
      registration.showNotification = async (...all) => { await put(...all); self.putUp += 1; };
    });
    const putUp = () => worker.evaluate(() => self.putUp);
    await push(chat);
    await expect.poll(putUp).toBe(1);
    await expect.poll(shown).toEqual([["@bo", "Sent you a message", "chat-1", "/activity"]]);
    // Looking at the list takes away the ones about it.
    await push({ title: "Human", body: "@bo liked your post", url: "/p/1", tag: "activity-like" });
    await expect.poll(putUp).toBe(2);
    await expect.poll(async () => (await shown()).length).toBe(2);
    await page.getByRole("banner").getByRole("link", { name: /Notifications/ }).tap();
    await expect.poll(async () => (await shown()).map((n) => n[2])).toEqual(["chat-1"]);
    // So does opening the post, and only the ones about that post.
    const post = await nia.words("Something to like");
    await push({ title: "Human", body: "@bo liked your post", url: `/p/${post.id}`, tag: `activity-like-${post.id}` });
    await push({ title: "Human", body: "@bo liked your post", url: "/p/2", tag: "activity-like-2" });
    await expect.poll(putUp).toBe(4);
    await page.evaluate((path) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open", path } })), `/p/${post.id}`);
    await expect(page).toHaveURL(new RegExp(post.id));
    await expect.poll(async () => (await shown()).map((n) => n[2]).sort()).toEqual(["activity-like-2", "chat-1"]);
    await page.goto("/activity");
    await expect.poll(async () => (await shown()).map((n) => n[2])).toEqual(["chat-1"]);
    // Logging out takes the rest: they say who writes to the person who was here.
    await page.goto("/settings");
    await expect.poll(async () => (await shown()).length).toBe(1);
    await page.getByRole("button", { name: "Log out", exact: true }).tap();
    await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
    await expect.poll(shown).toEqual([]);
    // Chrome won't sign up for real pushes in the private windows tests run in, and says so on each page.
    const others = problems.filter((p) => !p.includes("Push API in incognito"));
    problems.splice(0, problems.length, ...others);
  });
});
