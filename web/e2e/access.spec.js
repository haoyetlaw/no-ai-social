import { card, CLIP, expect, nav, PHOTO, signUp, test } from "./support.js";

// Using the app without a mouse, with a screen reader, with larger text or with less motion.
// What axe can find by itself is in accessibility.spec.js.

/** What a screen reader has been told since the page opened. */
async function listen(page) {
  await page.addInitScript(() => {
    window.said = [];
    new MutationObserver((all) => {
      for (const m of all) for (const n of m.addedNodes) if (m.target.ariaLive && n.textContent) window.said.push(n.textContent);
    }).observe(document, { childList: true, subtree: true });
  });
  return (words) => expect.poll(() => page.evaluate(() => window.said.join("\n"))).toContain(words);
}
const focused = (page) => page.locator(":focus");

async function postVideo(person, kind, title) {
  const { readFileSync } = await import("node:fs");
  const form = new FormData();
  form.append("file", new Blob([readFileSync(CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await person.call("POST", "/media", form);
  await expect.poll(async () => (media = await person.call("GET", `/media/${media.id}`)).status, { timeout: 30_000 }).toBe("ready");
  return person.call("POST", "/posts", { kind, title, caption: title, media_ids: [media.id] });
}

test("the keyboard skips the menu, and a new page is said out loud", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  const heard = await listen(page);
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(focused(page)).toHaveText("Skip to content");
  await expect(focused(page)).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toBeFocused();
  await nav(page, "Explore");
  await heard("Explore");
});

test("arrow keys move through tabs, and a button that saves keeps the keyboard", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const page = await visit(bob);
  await page.goto(`/${ada.username}`);
  const follow = page.getByRole("button", { name: "Follow", exact: true });
  await follow.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Following", exact: true })).toBeFocused();

  const tabs = page.getByRole("tablist", { name: "Posts by kind" }).getByRole("tab");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
});

test("larger text and stronger contrast apply at once and stay", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await page.goto("/settings?s=access");
  const size = () => page.locator(".settings-head p").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const grey = () => page.locator(".settings-head p").evaluate((el) => getComputedStyle(el).color);
  const [before, soft] = [await size(), await grey()];
  await page.getByRole("radio", { name: "Normal" }).focus();
  await page.keyboard.press("End");
  await expect(page.getByRole("radio", { name: "Largest" })).toBeChecked();
  expect(await size()).toBeCloseTo(before * 1.5, 1);
  await page.getByRole("checkbox", { name: "Stronger contrast" }).focus();
  await page.keyboard.press("Space");
  await expect.poll(grey).not.toBe(soft);
  await page.reload();
  await expect(page.getByRole("radio", { name: "Largest" })).toBeChecked();
  expect(await size()).toBeCloseTo(before * 1.5, 1);
});

test("the video player's buttons answer the keyboard", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await postVideo(ada, "video", "A long look");
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const video = page.locator(".vp-video");
  const paused = () => video.evaluate((v) => v.paused);
  await expect.poll(() => video.evaluate((v) => v.readyState)).toBeGreaterThan(1);
  await video.evaluate((v) => { v.loop = true; return v.play(); });
  const mute = page.locator(".vp-volume button");
  const was = await mute.getAttribute("aria-label");
  await mute.focus();
  await page.keyboard.press("Space");
  await expect(mute).not.toHaveAttribute("aria-label", was);
  expect(await paused()).toBe(false);

  await page.locator(".vp-gear").focus();
  await page.keyboard.press("Enter");
  await expect(focused(page)).toContainText("Playback speed");
  await page.keyboard.press("Enter");
  await expect(focused(page)).toContainText("Normal");
  await page.keyboard.press("ArrowDown");
  await expect(focused(page)).toContainText("1.25×");
  await page.keyboard.press("Enter");
  await expect(page.locator(".vp-gear")).toBeFocused();
  expect(await video.evaluate((v) => v.playbackRate)).toBe(1.25);

  // Away from the player, down scrolls the page instead of turning the sound down.
  const volume = await video.evaluate((v) => v.volume);
  await page.locator("main").focus();
  await page.keyboard.press("ArrowDown");
  expect(await video.evaluate((v) => v.volume)).toBe(volume);
});

test.describe("with less motion", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("videos and shorts wait for Play", async ({ visit }) => {
    const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
    const short = await postVideo(ada, "reel", "A quick one");
    await bob.follow(ada);
    const page = await visit(bob);
    await page.goto("/");
    const post = card(page, "A quick one");
    await post.scrollIntoViewIfNeeded();
    const video = post.locator("video");
    await expect(post.getByRole("button", { name: "Play video" })).toBeVisible();
    expect(await video.evaluate((v) => v.paused)).toBe(true);
    await post.getByRole("button", { name: "Play video" }).click();
    await expect.poll(() => video.evaluate((v) => v.paused)).toBe(false);

    await page.goto(`/p/${short.id}`);
    const first = page.locator(".short").first();
    await expect(first.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await first.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(() => first.locator("video").evaluate((v) => v.paused)).toBe(false);
  });
});

test("the photo editor keeps the keyboard inside and moves the photo with it", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.locator('.creator input[type="file"]').first().setInputFiles(PHOTO);
  await page.locator(".cr-edit").click();
  const editor = page.getByRole("dialog", { name: "Edit photo" });
  await expect(editor.locator(".ed-canvas")).toBeVisible();
  await expect(editor).toBeFocused();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    expect(await editor.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  await editor.getByRole("button", { name: "Square", exact: true }).click();
  const picture = () => editor.locator("canvas").first().evaluate((c) => c.toDataURL());
  await expect.poll(picture).not.toBe("");
  const before = await picture();
  await editor.locator(".ed-canvas").focus();
  for (const key of ["ArrowLeft", "ArrowUp"]) for (let i = 0; i < 4; i++) await page.keyboard.press(key);
  await expect.poll(picture).not.toBe(before);
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Create" })).toBeVisible();
});

test("a message is said out loud, and a call doesn't answer itself while you type", async ({ visit, browserName }) => {
  test.skip(browserName !== "chromium", "only Chrome can pretend to have a microphone");
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  await Promise.all([ada.follow(bob), bob.follow(ada)]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const [a, b] = await Promise.all([visit(ada), visit(bob)]);
  const heard = await listen(b);
  await Promise.all([a.goto(`/messages/${chat.id}`), b.goto(`/messages/${chat.id}`)]);
  await expect(b.locator(".composer-input")).toBeVisible();
  await a.locator(".composer-input").fill("Are you there?");
  await a.keyboard.press("Enter");
  await heard(`${ada.username}: Are you there?`);

  await b.locator(".composer-input").pressSequentially("I was just");
  await a.getByRole("button", { name: `Voice call ${bob.username}` }).click();
  const ring = b.getByRole("alertdialog");
  await expect(ring).toBeFocused();
  await b.keyboard.press("Space");
  await b.keyboard.press("Enter");
  await expect(ring).toBeVisible();
  await b.keyboard.press("Tab");
  await expect(ring.getByRole("button", { name: "Decline" })).toBeFocused();
  await b.keyboard.press("Tab");
  await b.keyboard.press("Enter"); // Answer
  await heard("Connected");
  await b.getByRole("button", { name: "End call" }).click();
  await expect(b.locator(".composer-input")).toBeFocused();
});
