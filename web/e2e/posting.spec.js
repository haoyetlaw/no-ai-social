import { card, CLIP, expect, nav, PHOTO, signUp, test, unique } from "./support.js";

const create = async (page, kind) => {
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  if (kind) await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: kind }).click();
  return box;
};
const pick = async (page, box, path) => {
  const chooser = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Select from your device" }).click();
  await (await chooser).setFiles(path);
};

test("post words, edit them, then delete the post", async ({ visit }) => {
  const page = await visit(await signUp("wren"));
  await page.goto("/");
  const words = `Fresh bread ${unique("w")}`;
  const box = await create(page, "Words");
  await box.getByPlaceholder("What's on your mind?").fill(words);
  await box.locator(".cr-head").getByRole("button", { name: "Post", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//);
  await expect(page.locator(".tp-focus-text")).toHaveText(words);

  await page.locator(".tp-focus").getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByPlaceholder("Write a caption…").fill(`${words}, still warm`);
  await page.getByRole("button", { name: "Save", exact: true }).last().click();
  await expect(page.locator(".tp-focus-text")).toHaveText(`${words}, still warm`);

  await nav(page, "Home");
  await expect(card(page, `${words}, still warm`)).toBeVisible();
  await card(page, words).getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(card(page, words)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(card(page, words)).toHaveCount(0);
});

test("post a photo with a caption, and see it on the profile", async ({ visit }) => {
  const pia = await signUp("pia");
  const page = await visit(pia);
  await page.goto("/");
  const box = await create(page);
  await pick(page, box, PHOTO);
  await box.getByPlaceholder(/Write a caption/).fill("Harbour at six #boats");
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//);
  const img = page.locator(".detail-media img").first();
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el) => el.naturalWidth), { message: "the picture loads" }).toBeGreaterThan(0);
  await expect(page.getByRole("link", { name: "#boats" }).first()).toHaveAttribute("href", "/tags/boats");
  await nav(page, "Profile");
  await expect(page.locator(".stats")).toContainText("1 post");
});

test("post a long video, and it plays", async ({ visit }) => {
  const page = await visit(await signUp("vic"));
  await page.goto("/");
  const box = await create(page, "Video");
  await pick(page, box, CLIP);
  await box.getByPlaceholder("Add a title that describes your video").fill("Making a kite");
  await box.getByRole("button", { name: "Publish" }).click({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Making a kite", level: 1 })).toBeVisible();
  const video = page.locator(".watch-player video").first();
  await video.evaluate((v) => { v.muted = true; return v.play(); });
  await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(0.2);
});

test("a short plays, and its comments open over it", async ({ visit, browserName }) => {
  const page = await visit(await signUp("sam"));
  await page.goto("/");
  const box = await create(page, "Short");
  await pick(page, box, CLIP);
  await box.getByPlaceholder(/Write a caption/).fill("Quick spin");
  await box.getByRole("button", { name: "Share", exact: true }).click({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/p\//);
  const short = page.locator(".short.is-active");
  await expect(short).toContainText("Quick spin");
  // Playwright's WebKit for Linux never starts any looping video, not even on an empty page.
  // Safari has its own player, so there the test only checks everything around the video.
  if (browserName !== "webkit") await expect.poll(() => short.locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0.1);
  await short.getByRole("button", { name: "Comment", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Comments" });
  await sheet.getByLabel("Add a comment").fill("Dizzy now");
  await sheet.getByRole("button", { name: "Post", exact: true }).click();
  await expect(sheet.locator(".comment", { hasText: "Dizzy now" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
});

test("a draft stays private until it's published", async ({ visit }) => {
  const dee = await signUp("dee");
  const fan = await signUp("fan");
  await fan.follow(dee);
  const words = `Half an idea ${unique("d")}`;
  const page = await visit(dee);
  await page.goto("/");
  const box = await create(page, "Words");
  await box.getByPlaceholder("What's on your mind?").fill(words);
  await box.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText("Only you can see this.", { exact: false })).toBeVisible();

  const fanPage = await visit(fan);
  await fanPage.goto(page.url());
  await expect(fanPage.getByRole("heading", { name: "This post isn't here" })).toBeVisible();

  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Only you can see this.", { exact: false })).toHaveCount(0);
  await fanPage.goto("/");
  await expect(card(fanPage, words)).toBeVisible();
});

test("a poll counts votes", async ({ visit }) => {
  const asker = await signUp("asker");
  const voter = await signUp("voter");
  const page = await visit(asker);
  await page.goto("/");
  const box = await create(page, "Words");
  await box.getByPlaceholder("What's on your mind?").fill("Tea or coffee?");
  await box.getByRole("button", { name: /^Poll/ }).click();
  await box.getByRole("button", { name: "Add a poll" }).click();
  await box.getByLabel("Choice 1").fill("Tea");
  await box.getByLabel("Choice 2").fill("Coffee");
  await box.locator(".cr-head").getByRole("button", { name: "Post", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//);

  const other = await visit(voter);
  await other.goto(page.url());
  // The first poll on the page is this post's; other posts are suggested below it.
  const poll = other.locator(".poll").first();
  await poll.getByRole("button", { name: "Tea", exact: true }).click();
  await expect(poll).toContainText("100%");
  await expect(poll).toContainText("1 vote");
});

test("a half-made post isn't lost by accident", async ({ visit }) => {
  const page = await visit(await signUp("ola"));
  await page.goto("/");
  const box = await create(page);
  await pick(page, box, PHOTO);
  await box.getByPlaceholder(/Write a caption/).fill("Nearly done");
  await box.getByRole("button", { name: "Words" }).click();
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("The photo you picked will be removed");
  await question.getByRole("button", { name: "Keep editing" }).click();
  await expect(box.locator(".cr-stage img")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(question).toContainText("Discard this post?");
  await question.getByRole("button", { name: "Keep editing" }).click();
  await expect(box.getByPlaceholder(/Write a caption/)).toHaveValue("Nearly done");
  await page.keyboard.press("Escape");
  await question.getByRole("button", { name: "Discard" }).click();
  await expect(box).toHaveCount(0);
});

test("a photo cropped in the editor is posted cropped", async ({ visit }) => {
  const page = await visit(await signUp("edie"));
  await page.goto("/");
  const box = await create(page);
  await pick(page, box, PHOTO);
  await box.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.locator(".ed-backdrop");
  await editor.getByRole("button", { name: "Square" }).click();
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(box.getByRole("button", { name: "Edited" })).toBeVisible();
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//);
  const size = () => page.locator(".detail-media img").first().evaluate((el) => (el.naturalWidth ? el.naturalWidth / el.naturalHeight : 0));
  await expect.poll(size).toBeCloseTo(1, 1);
});
