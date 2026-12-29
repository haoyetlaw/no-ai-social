import { readFileSync } from "node:fs";
import { CLIP, LONG_CLIP, expect, signUp, test } from "./support.js";

/** Puts a video up once, and as many posts with it as asked. `media` is what the API answered for the file. */
async function upload(person, path) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(path)], { type: "video/mp4" }), "clip.mp4");
  let media = await person.call("POST", "/media", form);
  await expect.poll(async () => (media = await person.call("GET", `/media/${media.id}`)).status ?? "ready", { timeout: 60_000 }).not.toBe("processing");
  return media;
}
async function watchable(person, more = {}) {
  const media = await upload(person, LONG_CLIP);
  return person.call("POST", "/posts", { kind: "video", title: "A long walk", caption: "", media_ids: [media.id], ...more });
}
async function shorts(person, n) {
  const made = [];
  for (let i = 1; i <= n; i++) {
    const media = await upload(person, CLIP);
    made.push(await person.call("POST", "/posts", { kind: "reel", caption: `Short number ${i}`, media_ids: [media.id] }));
  }
  return made;
}

/** The position (in seconds) the device remembers for a video. */
const remembered = (page, id) => page.evaluate((k) => Number(localStorage.getItem(k)), `human:resume:${id}`);
const playerOf = (page) => page.getByTestId("video-player");
const jump = (page, to) => page.locator(".vp-video").evaluate((v, t) => new Promise((done) => { v.onseeked = done; v.currentTime = t; }), to);
const at = (page) => page.locator(".vp-video").evaluate((v) => v.currentTime);
/** As if the app was put away, or opened again. */
const setHidden = (page, hidden) => page.evaluate((h) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);
const activeShort = (page) => page.locator(".short.is-active");

test("a video is picked up where it was left, also after changing the quality", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  await page.keyboard.press("k");
  await player.getByRole("button", { name: "Settings" }).click();
  await player.getByRole("menuitem", { name: /^Quality/ }).click();
  await player.getByRole("menuitemradio", { name: /^480p/ }).click();
  await expect.poll(() => page.locator(".vp-video").evaluate((v) => v.videoHeight)).toBe(480);
  await page.keyboard.press("5"); // halfway: 15 seconds
  await page.getByRole("link", { name: "Home", exact: true }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => remembered(page, post.id)).toBeGreaterThanOrEqual(15);
});

test("swiping fast through shorts keeps the sound on", async ({ visit }) => {
  const ada = await signUp("ada");
  await shorts(ada, 3);
  const page = await visit(ada);
  // They take their time, so they are left before they could start.
  await page.route(/\/media\/videos\//, async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue().catch(() => {}); });
  await page.goto("/reels");
  await activeShort(page).getByRole("button", { name: "Turn sound on" }).click();
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("ArrowDown");
    await expect(activeShort(page)).toHaveAttribute("data-idx", String(i + 1));
  }
  await expect.poll(() => activeShort(page).locator("video").evaluate((v) => !v.paused && v.currentTime > 0), { timeout: 15_000 }).toBe(true);
  expect(await activeShort(page).locator("video").evaluate((v) => v.muted)).toBe(false);
});

test("pressing down twice quickly goes two shorts on", async ({ visit }) => {
  const ada = await signUp("ada");
  await shorts(ada, 3);
  const page = await visit(ada);
  await page.goto("/reels");
  await expect(page.locator('.short[data-idx="2"]')).toBeAttached();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(activeShort(page)).toHaveAttribute("data-idx", "2");
});

test("a press of the down key isn't lost when the browser drops the glide", async ({ visit }) => {
  const ada = await signUp("ada");
  await shorts(ada, 3);
  const page = await visit(ada);
  await page.goto("/reels");
  await expect(page.locator('.short[data-idx="1"]')).toBeAttached();
  await expect(activeShort(page).locator(".short-wait")).toHaveCount(0);
  // What Firefox now and then does by itself while a page is still filling in: it drops the glide and goes back.
  await page.evaluate(() => {
    const box = document.querySelector(".shorts");
    box.addEventListener("scroll", () => box.scrollTo({ top: 0, behavior: "instant" }), { once: true });
  });
  await page.keyboard.press("ArrowDown");
  await expect(activeShort(page)).toHaveAttribute("data-idx", "1");
  await page.waitForTimeout(800);
  await expect(activeShort(page)).toHaveAttribute("data-idx", "1");
});

test("coming back to Shorts from a profile lands on the same short", async ({ visit }) => {
  const ada = await signUp("ada");
  await shorts(ada, 3);
  const page = await visit(ada);
  await page.goto("/reels");
  await expect(activeShort(page)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(activeShort(page)).toHaveAttribute("data-idx", "1");
  await expect.poll(() => page.locator(".shorts").evaluate((el) => el.scrollTop / el.clientHeight)).toBe(1); // it stopped gliding
  const label = await activeShort(page).getAttribute("aria-label");
  await activeShort(page).locator(".short-name").click();
  await expect(page).not.toHaveURL(/reels/);
  await page.goBack();
  await expect(activeShort(page)).toHaveAttribute("aria-label", label);
});

test("a short that can't be loaded says so and can be tried again", async ({ visit }) => {
  const ada = await signUp("ada");
  const [post] = await shorts(ada, 1);
  const page = await visit(ada);
  await page.route(/\/media\/videos\//, (r) => r.abort());
  await page.goto(`/p/${post.id}`);
  await expect(activeShort(page).getByRole("alert")).toBeVisible();
  await page.unroute(/\/media\/videos\//);
  await activeShort(page).getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => activeShort(page).locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0);
});

test("up next doesn't go back and forth between two videos", async ({ visit }) => {
  const ada = await signUp("ada");
  for (const title of ["One", "Two", "Three"]) await watchable(ada, { title });
  const bob = await signUp("bob");
  const page = await visit(bob);
  const first = (await bob.call("GET", "/explore?type=videos")).items[0];
  await page.goto(`/p/${first.id}`);
  const seen = [page.url()];
  for (let i = 0; i < 2; i++) {
    await expect(playerOf(page)).toHaveClass(/vp-playing/);
    await expect(page.locator(".up-next .video-card").first()).toBeVisible();
    await page.locator(".vp-video").evaluate((v) => { v.currentTime = v.duration - 0.1; });
    await page.locator("#vp-next-link").click();
    await expect.poll(() => page.url()).not.toBe(seen.at(-1));
    seen.push(page.url());
  }
  expect(new Set(seen).size).toBe(3);
});

test("the keyboard still works after moving the volume with the mouse", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  await player.getByRole("button", { name: /mute/i }).hover();
  await player.getByRole("slider", { name: "Volume" }).click();
  await page.keyboard.press("k");
  await expect(player).not.toHaveClass(/vp-playing/);
});

test("a time in the description or a comment jumps there", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada, { caption: "0:25 the bridge, 1:20:00 is too far, and a score of 3:2" });
  await ada.call("POST", `/posts/${post.id}/comments`, { body: "Look at 0:12!" });
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  await expect(playerOf(page)).toHaveClass(/vp-playing/);
  await expect(page.locator(".watch-caption .time-link")).toHaveText(["0:25"]);
  await page.getByRole("button", { name: "Go to 0:25 in the video" }).click();
  await expect.poll(() => at(page)).toBeGreaterThanOrEqual(25);
  await page.getByRole("button", { name: "Go to 0:12 in the video" }).click();
  await expect.poll(() => at(page)).toBeLessThan(20);
  await expect.poll(() => at(page)).toBeGreaterThanOrEqual(12);
});

test("holding a video down plays it twice as fast until it's let go", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  const speed = () => page.locator(".vp-video").evaluate((v) => v.playbackRate);
  await player.hover();
  await page.mouse.down();
  await expect.poll(speed).toBe(2);
  await expect(player.locator(".fast-mark")).toBeVisible();
  await page.mouse.up();
  await expect.poll(speed).toBe(1);
  await page.waitForTimeout(400); // a click would have paused it by now
  await expect(player).toHaveClass(/vp-playing/);
});

test("a long video that breaks off goes on from there after Try again", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  await jump(page, 15);
  await expect.poll(() => remembered(page, post.id)).toBeGreaterThanOrEqual(15);
  await page.route(/\/media\/videos\//, (r) => r.abort());
  await page.locator(".vp-video").evaluate((v) => v.load());
  await expect(player.getByRole("alert")).toContainText("couldn't be played");
  await page.unroute(/\/media\/videos\//);
  await player.getByRole("button", { name: "Try again" }).click();
  await expect(player).toHaveClass(/vp-playing/);
  await expect(player.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => at(page)).toBeGreaterThanOrEqual(14);
});

test("going on to the next video can be turned off, and stays off", async ({ visit }) => {
  const ada = await signUp("ada");
  await watchable(ada, { title: "One" });
  const post = await watchable(ada, { title: "Two" });
  const page = await visit(await signUp("bob"));
  const player = playerOf(page);
  const end = async () => {
    await expect(player).toHaveClass(/vp-playing/);
    await page.locator(".vp-video").evaluate((v) => { v.currentTime = v.duration - 0.1; });
  };
  await page.goto(`/p/${post.id}`);
  await expect(page.locator(".up-next .video-card").first()).toBeVisible();
  await end();
  await expect(player.getByText(/^Up next in/)).toBeVisible();
  await player.getByRole("button", { name: "Cancel" }).click();
  await player.getByRole("button", { name: "Settings" }).click();
  await player.getByRole("menuitemcheckbox", { name: /^Go on to the next video/ }).click();
  await page.reload();
  await expect(page.locator(".up-next .video-card").first()).toBeVisible();
  await end();
  await expect(player.getByText("Up next", { exact: true })).toBeVisible();
});

test("a short stops while the app is away, and goes on after", async ({ visit }) => {
  const ada = await signUp("ada");
  const [post] = await shorts(ada, 1);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const stopped = () => activeShort(page).locator("video").evaluate((v) => v.paused);
  await expect.poll(stopped).toBe(false);
  await setHidden(page, true);
  await expect.poll(stopped).toBe(true);
  await setHidden(page, false);
  await expect.poll(stopped).toBe(false);
  // One that was paused by hand stays paused.
  await activeShort(page).getByRole("button", { name: "Pause", exact: true }).click();
  await setHidden(page, true);
  await setHidden(page, false);
  await page.waitForTimeout(300);
  expect(await stopped()).toBe(true);
});

/** Holds up what `url` matches until the function it gives back is called. */
async function holdUp(page, url) {
  let go;
  const until = new Promise((r) => (go = r));
  await page.route(url, async (route) => {
    await until;
    await route.continue().catch(() => {});
  });
  return go;
}
const VIDEOS = /\/media\/videos\//;
const leftAt = (page, id, s) => page.addInitScript(([k, t]) => localStorage.setItem(k, t), [`human:resume:${id}`, String(s)]);
const pickQuality = async (player, name) => {
  await player.getByRole("button", { name: "Settings" }).click();
  await player.getByRole("menuitem", { name: /^Quality/ }).click();
  await player.getByRole("menuitemradio", { name }).click();
};
/** Someone who doesn't want videos to start by themselves. */
const noAutoplay = (page) => page.addInitScript(() => localStorage.setItem("human:access", JSON.stringify({ autoplay: false })));

test("a time tapped before the video has loaded counts more than where it was left", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada, { caption: "0:25 the bridge" });
  const page = await visit(ada);
  await leftAt(page, post.id, 10);
  const letGo = await holdUp(page, VIDEOS);
  await page.goto(`/p/${post.id}`);
  await page.getByRole("button", { name: "Go to 0:25 in the video" }).click();
  letGo();
  await expect(playerOf(page)).toHaveClass(/vp-playing/);
  await expect.poll(() => page.locator(".vp-video").evaluate((v) => v.readyState)).toBeGreaterThan(1);
  expect(await at(page)).toBeGreaterThanOrEqual(24.9);
});

test("another quality picked while the video loads still starts where it was left", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await leftAt(page, post.id, 12);
  const letGo = await holdUp(page, VIDEOS);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await pickQuality(player, /^540p/);
  letGo();
  await expect(player).toHaveClass(/vp-playing/);
  expect(await at(page)).toBeGreaterThanOrEqual(12);
});

test("changing the quality twice keeps the place", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  await jump(page, 15);
  const letGo = await holdUp(page, VIDEOS);
  await pickQuality(player, /^540p/);
  await pickQuality(player, /^Auto/);
  letGo();
  await expect(player).toHaveClass(/vp-playing/);
  await expect.poll(() => at(page)).toBeGreaterThanOrEqual(15);
});

for (const [which, name] of [["another", /^540p/], ["the same", /^Auto/]]) test(`picking ${which} quality after the video broke off goes on from there`, async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await watchable(ada);
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const player = playerOf(page);
  await expect(player).toHaveClass(/vp-playing/);
  await jump(page, 15);
  await page.route(VIDEOS, (r) => r.abort());
  await page.locator(".vp-video").evaluate((v) => v.load());
  await expect(player.getByRole("alert")).toContainText("couldn't be played");
  await page.unroute(VIDEOS);
  await pickQuality(player, name);
  await expect(player.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => at(page)).toBeGreaterThanOrEqual(15);
});

test("with videos that wait for you, none starts because the connection is back", async ({ visit }) => {
  const ada = await signUp("ada");
  const [post, [short]] = await Promise.all([watchable(ada), shorts(ada, 1)]);
  for (const [id, video] of [[post.id, ".vp-video"], [short.id, ".short.is-active video"]]) {
    const page = await visit(ada);
    await noAutoplay(page);
    await page.route(VIDEOS, (r) => r.abort());
    await page.goto(`/p/${id}`);
    await expect(page.getByRole("alert").filter({ hasText: "couldn't be played" })).toBeVisible();
    await page.unroute(VIDEOS);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(() => page.locator(video).evaluate((v) => v.readyState)).toBeGreaterThan(0);
    await page.waitForTimeout(400);
    expect(await page.locator(video).evaluate((v) => v.paused && v.currentTime === 0)).toBe(true);
  }
  // Pressing Try again is asking for it. In a new browser: Firefox plays what it has loaded before without asking.
  const page = await visit(ada);
  await noAutoplay(page);
  await page.route(VIDEOS, (r) => r.abort());
  await page.goto(`/p/${short.id}`);
  await expect(activeShort(page).getByRole("alert")).toBeVisible();
  await page.unroute(VIDEOS);
  await activeShort(page).getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => activeShort(page).locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0);
});
