import { readFileSync } from "node:fs";
import { expect, LONG_CLIP, signUp, test, unique } from "./support.js";

// Long names and unbroken words are what usually push a page sideways on a phone.
const LONG = "Averyveryverylongwordwithoutanyspacesinitwhichhastobreaksomewhereonaphonescreen";

/** What sticks out past the right edge, if the page can be dragged sideways. */
const overflow = (page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= width) return [];
    return [...document.querySelectorAll("main *")].filter((el) => el.getBoundingClientRect().right > width + 1).slice(0, 5).map((el) => el.className || el.tagName);
  });

test("no page slides sideways", async ({ visit }) => {
  const [me, friend] = await Promise.all([signUp("extraordinarilylong"), signUp("friend")]);
  await me.call("PATCH", "/me", { display_name: LONG.slice(0, 50), bio: LONG });
  await me.follow(friend);
  const post = await me.words(`${LONG} ${unique("l")}`);
  await me.photo(LONG);
  await friend.call("POST", `/posts/${post.id}/comments`, { body: LONG });
  const chat = await me.call("POST", "/conversations", { usernames: [friend.username] });
  const page = await visit(me);
  for (const path of ["/", "/explore", "/search", `/search?q=${me.username}`, "/activity", "/me/comments", "/messages", `/messages/${chat.id}`, `/${me.username}`, `/p/${post.id}`, "/settings", "/settings?s=profile", "/settings?s=account", "/settings?s=privacy", "/settings?s=notifications", "/help", "/support/new", "/privacy", "/terms"]) {
    await test.step(path, async () => {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      expect(await overflow(page), `${path} is wider than the screen`).toEqual([]);
    });
  }
});

test("the bottom bar gets you around, and post words from it", async ({ visit }) => {
  const page = await visit(await signUp("pam"));
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Main" });
  await expect(bar).toBeInViewport({ ratio: 1 });
  await bar.getByRole("link", { name: "Explore" }).tap();
  await expect(page).toHaveURL(/\/explore/);
  await bar.getByRole("button", { name: "Create" }).tap();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("button", { name: "Words" }).tap();
  await box.getByPlaceholder("What's on your mind?").fill("Sent from the bus");
  await box.locator(".cr-head").getByRole("button", { name: "Post", exact: true }).tap();
  await expect(page.locator(".tp-focus-text")).toHaveText("Sent from the bus");
});

test("the message box is on screen in a chat", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const page = await visit(ada);
  await page.goto(`/messages/${chat.id}`);
  await expect(page.locator(".composer-input")).toBeInViewport({ ratio: 1 });
  // Enter starts a new line, as on every phone. The button sends.
  await page.locator(".composer-input").fill("On my way");
  await page.locator(".composer-input").press("Enter");
  await page.locator(".composer-input").pressSequentially("Ten minutes");
  await page.getByRole("button", { name: "Send", exact: true }).tap();
  await expect(page.locator(".bubble .pre")).toHaveText("On my way\nTen minutes");
});

test("swipe a message to reply to it", async ({ visit, browserName }) => {
  test.skip(browserName !== "chromium", "only Chrome can be given a real swipe");
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await bob.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "Tea or coffee?" });
  const page = await visit(ada);
  await page.goto(`/messages/${chat.id}`);
  // The note about encryption moves the message down when it comes, so measure once all is there.
  await expect(page.getByText("Not end-to-end encrypted yet")).toBeVisible();
  await page.waitForLoadState("networkidle");
  const box = await page.locator(".bubble", { hasText: "Tea or coffee?" }).boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (far) => {
    const at = (x) => [{ x: box.x + 20 + x, y: box.y + box.height / 2 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
    for (let x = 6; x <= far; x += 6) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(x) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await swipe(36);
  await page.waitForTimeout(600);
  await expect(page.locator(".reply-banner")).toHaveCount(0);
  await expect(page.locator(".msg-sheet")).toHaveCount(0);
  await swipe(90);
  await expect(page.locator(".reply-banner")).toContainText("Tea or coffee?");
});

test("a video on a phone: taps, scrolling past it, skipping and the whole screen", async ({ visit }) => {
  const ada = await signUp("ada");
  const form = new FormData();
  form.append("file", new Blob([readFileSync(LONG_CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await ada.call("POST", "/media", form);
  await expect.poll(async () => (media = await ada.call("GET", `/media/${media.id}`)).status ?? "ready", { timeout: 60_000 }).not.toBe("processing");
  const post = await ada.call("POST", "/posts", { kind: "video", title: "A long walk", caption: "", media_ids: [media.id] });
  const page = await visit(ada);
  // A browser without a full screen for pages, like the one inside the Android app.
  await page.addInitScript(() => {
    for (const k of ["requestFullscreen", "webkitRequestFullscreen"]) delete Element.prototype[k];
    delete HTMLVideoElement.prototype.webkitEnterFullscreen;
  });
  await page.goto(`/p/${post.id}`);
  const player = page.getByTestId("video-player");
  await expect(player).toHaveClass(/vp-playing/);
  await expect(player).not.toHaveClass(/vp-active/); // the controls went away by themselves
  const at = () => page.locator(".vp-video").evaluate((v) => v.currentTime);
  const box = await player.boundingBox();
  const finger = (type, x, y) => page.locator(".vp-surface").evaluate((el, [t, cx, cy]) => {
    const touch = new Touch({ identifier: 1, target: el, clientX: cx, clientY: cy });
    el.dispatchEvent(new TouchEvent(t, { bubbles: true, cancelable: true, touches: t === "touchend" ? [] : [touch], changedTouches: [touch] }));
  }, [type, x, y]);

  // Two swipes up the page that start on the video aren't taps, and don't skip.
  const before = await at();
  for (let i = 0; i < 2; i++) {
    await finger("touchstart", box.x + box.width * 0.9, box.y + 150);
    await finger("touchend", box.x + box.width * 0.9, box.y + 40);
  }
  await expect(player).not.toHaveClass(/vp-active/);
  expect((await at()) - before).toBeLessThan(5);

  // Three taps on the right go 20 seconds on.
  const from = await at();
  await page.locator(".vp-surface").evaluate((el, [x, y]) => {
    for (let i = 0; i < 3; i++) {
      const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [touch], changedTouches: [touch] }));
      el.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], changedTouches: [touch] }));
    }
  }, [box.x + box.width * 0.9, box.y + box.height / 2]);
  await expect(player.locator(".vp-flash-text")).toHaveText("20 seconds");
  expect(await at()).toBeGreaterThanOrEqual(from + 19);

  // The big button in the middle.
  if (!(await player.locator(".vp-middle .main").isVisible())) await player.tap({ position: { x: box.width / 2, y: 30 } });
  await player.locator(".vp-middle .main").tap();
  await expect(player).not.toHaveClass(/vp-playing/);

  await player.getByRole("button", { name: /^Fullscreen/ }).tap();
  const screen = page.viewportSize();
  await expect.poll(async () => { const b = await player.boundingBox(); return [b.x, b.y, b.width, b.height]; }).toEqual([0, 0, screen.width, screen.height]);
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await player.boundingBox()).height).toBeLessThan(screen.height / 2);
});
