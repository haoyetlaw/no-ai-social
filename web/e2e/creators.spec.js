import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { card, CLIP, expect, nav, signUp, test, unique } from "./support.js";

async function video(person, body) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await person.call("POST", "/media", form);
  await expect.poll(async () => (media = await person.call("GET", `/media/${media.id}`)).status ?? "ready", { timeout: 60_000 }).not.toBe("processing");
  return person.call("POST", "/posts", { kind: "video", caption: "", media_ids: [media.id], ...body });
}
const accessible = async (page, part) => {
  // Pages fade in, and half-faded words have too little contrast.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
  const { violations } = await new AxeBuilder({ page }).include(part).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
};
/** A time as the date and time field takes it. */
const field = (ms) => {
  const d = new Date(Date.now() + ms);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

test("schedule a post, change its time, and it goes out by itself", async ({ visit }) => {
  const sky = await signUp("sky");
  const fan = await signUp("fan");
  await fan.follow(sky);
  const words = `See you tomorrow ${unique("s")}`;
  const page = await visit(sky);
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: "Words" }).click();
  await box.getByPlaceholder("What's on your mind?").fill(words);
  await box.getByRole("button", { name: /^When to post/ }).click();
  await box.getByLabel("Later").check();
  await box.getByLabel("Day and time").fill(field(2 * 86400000));
  await accessible(page, ".cr-section.open");
  await box.locator(".cr-head").getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//);
  const bar = page.locator(".draft-bar");
  await expect(bar).toContainText("Scheduled for");
  const url = page.url();

  await nav(page, "Profile");
  await page.getByRole("button", { name: "More kinds of posts" }).click();
  await page.getByRole("menuitem", { name: "Drafts" }).click();
  await expect(page.getByRole("heading", { name: "Scheduled" })).toBeVisible();

  const reader = await visit(fan);
  await reader.goto("/");
  await expect(card(reader, words)).toHaveCount(0);

  await page.goto(url);
  await bar.getByRole("button", { name: "Change" }).click();
  const dialog = page.getByRole("dialog", { name: "Change the time" });
  await dialog.getByLabel("Day and time").fill(field(3 * 86400000));
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Nobody wants to wait for a whole minute here, so the last change is made without the field.
  await sky.call("POST", `/posts/${url.split("/p/")[1]}/schedule`, { publish_at: new Date(Date.now() + 1500).toISOString() });
  await page.reload();
  await expect(page.locator("main").getByText(words).first()).toBeVisible();
  await expect(bar).toHaveCount(0, { timeout: 30_000 });
  await reader.reload();
  await expect(card(reader, words)).toBeVisible();
});

test("your numbers count who saw a post, and only you see them", async ({ visit }) => {
  const nia = await signUp("nia");
  const fan = await signUp("fan");
  await fan.follow(nia);
  const post = await nia.words(`Counting sheep ${unique("n")}`);
  const reader = await visit(fan);
  await reader.goto("/");
  await expect(card(reader, "Counting sheep")).toBeVisible();
  await reader.waitForResponse((r) => r.url().endsWith("/api/views") && r.ok(), { timeout: 20_000 });
  await expect.poll(async () => (await nia.call("GET", `/posts/${post.id}/numbers`)).views, { timeout: 20_000 }).toBe(1);
  await card(reader, "Counting sheep").getByRole("button", { name: "More options" }).click();
  await expect(reader.getByRole("menuitem", { name: "Report" })).toBeVisible();
  await expect(reader.getByRole("menuitem", { name: "See its numbers" })).toHaveCount(0);

  const page = await visit(nia);
  await page.goto(`/${nia.username}`);
  await page.getByRole("link", { name: "Your numbers" }).click();
  await expect(page.locator(".tile", { hasText: "Views" })).toContainText("1");
  await expect(page.locator(".tile", { hasText: "New followers" })).toContainText("1");
  await expect(page.locator(".numbers-list")).toContainText("Counting sheep");
  await expect(page.locator(".numbers")).not.toContainText(fan.username);
  await page.getByRole("button", { name: "Show table" }).click();
  await expect(page.getByRole("columnheader", { name: "Views" })).toBeVisible();
  await accessible(page, ".numbers");
  await page.locator(".numbers-list a").first().click();
  await page.locator(".tp-focus").getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "See its numbers" }).click();
  await expect(page.getByRole("dialog", { name: "This post's numbers" }).locator(".tile").first()).toContainText("1");
});

test("a series plays in order and its author can change it", async ({ visit }) => {
  const kit = await signUp("kit");
  const series = await kit.call("POST", "/series", { title: "Building a kite" });
  const [frame] = [await video(kit, { title: "The frame", series_id: series.id }), await video(kit, { title: "The sail", series_id: series.id })];
  const tail = await video(kit, { title: "The tail" });
  const page = await visit(kit);
  await page.goto(`/p/${tail.id}`);
  await page.locator(".watch-actions").getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Add to a series…" }).click();
  const dialog = page.getByRole("dialog", { name: "Series" });
  await dialog.getByLabel("Series", { exact: true }).selectOption({ label: "Building a kite" });
  await accessible(page, ".modal");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".series-line")).toContainText("Part 3 of 3");

  const visitor = await visit();
  await visitor.goto(`/p/${frame.id}`);
  await expect(visitor.locator(".series-line")).toContainText("Part 1 of 3");
  // Two seconds long. It plays by itself where the browser allows that.
  await visitor.locator(".watch-player video").first().evaluate((v) => {
    if (!v.paused || v.ended) return;
    v.muted = true;
    // The app may be starting it at the same moment, which calls this one off.
    return v.play().catch(() => {});
  });
  await expect(visitor.locator(".vp-next-card")).toContainText("The sail");
  await visitor.locator(".vp-next-actions").getByRole("button", { name: "Cancel" }).click();
  await accessible(visitor, ".series-box");
  await visitor.locator(".series-line a").click();
  await expect(visitor.getByRole("heading", { name: "Building a kite" })).toBeVisible();
  await expect(visitor.getByRole("button", { name: "Options for The tail" })).toHaveCount(0);

  await page.locator(".series-line a").click();
  const titles = page.locator(".series-list .video-row-title");
  await page.getByRole("button", { name: "Options for The tail" }).click();
  await page.getByRole("menuitem", { name: "Move up" }).click();
  await expect(titles).toHaveText(["The frame", "The tail", "The sail"]);
  await page.getByRole("button", { name: "Options for The frame" }).click();
  await page.getByRole("menuitem", { name: "Take out of the series" }).click();
  // Reloading before it's saved would call it off.
  await expect(page.locator(".toast")).toContainText("Taken out of the series");
  await page.reload();
  await expect(titles).toHaveText(["The tail", "The sail"]);
  await accessible(page, ".series-page");
});

test("a post meant for later never goes out now because its time was cleared", async ({ visit }) => {
  const sky = await signUp("sky");
  const page = await visit(sky);
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: "Words" }).click();
  await box.getByPlaceholder("What's on your mind?").fill("Not yet");
  await box.getByRole("button", { name: /^When to post/ }).click();
  await box.getByLabel("Later").check();
  await box.getByLabel("Day and time").fill("");
  const go = box.locator(".cr-head").getByRole("button", { name: "Schedule", exact: true });
  await expect(go).toBeDisabled();
  await expect(box.getByLabel("Later")).toBeChecked();
  await box.getByLabel("Day and time").fill(field(86400000));
  await expect(go).toBeEnabled();
  await box.getByLabel("Now").check();
  await expect(box.locator(".cr-head").getByRole("button", { name: "Post", exact: true })).toBeEnabled();
});

test("drafts that can't be loaded aren't shown as no drafts", async ({ visit }) => {
  const sky = await signUp("sky");
  await sky.call("POST", "/posts", { kind: "text", caption: "Half a thought", media_ids: [], draft: true });
  const page = await visit(sky);
  await page.route("**/api/me/drafts", (r) => r.abort());
  await page.goto(`/${sky.username}?tab=drafts`);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByText("No drafts")).toHaveCount(0);
  await page.unroute("**/api/me/drafts");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("main").getByText("Half a thought")).toBeVisible();
});

test("the next part of a series waits for someone writing a comment", async ({ visit }) => {
  const kit = await signUp("kit");
  const series = await kit.call("POST", "/series", { title: "Kites" });
  const first = await video(kit, { title: "The frame", series_id: series.id });
  await video(kit, { title: "The sail", series_id: series.id });
  const page = await visit(kit);
  await page.goto(`/p/${first.id}`);
  await expect(page.locator(".series-line")).toContainText("Part 1 of 2");
  const comment = page.getByPlaceholder("Add a comment…");
  await comment.fill("What I liked is");
  await page.locator(".watch-player video").first().evaluate((v) => {
    if (!v.paused || v.ended) return;
    v.muted = true;
    return v.play().catch(() => {});
  });
  await expect.poll(() => page.locator(".watch-player video").first().evaluate((v) => v.ended)).toBe(true);
  // It would have moved on after 8 seconds.
  await page.waitForTimeout(9500);
  await expect(page).toHaveURL(new RegExp(first.id));
  await expect(comment).toHaveValue("What I liked is");
});
