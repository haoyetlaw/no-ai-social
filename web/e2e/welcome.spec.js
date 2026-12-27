import { card, expect, nav, PASSWORD, PHOTO, signUp, test, unique } from "./support.js";

test("a new person adds a photo and a bio, follows someone by interest, and lands on a full feed", async ({ page }) => {
  const maker = await signUp("maker");
  const words = `Clay on everything ${unique("w")}`;
  await maker.words(`${words} #ceramics`);

  await page.goto("/signup");
  const who = unique("Ada").replace("_", " ");
  await page.getByLabel("Email", { exact: true }).fill(`${unique("ada")}@test.com`);
  await page.getByLabel("Full name").fill(who);
  // The username follows the name until you write your own.
  await expect(page.getByLabel("Username", { exact: true })).toHaveValue(who.toLowerCase().replace(" ", "."));
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();

  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add a photo" }).click();
  await (await chooser).setFiles(PHOTO);
  await page.getByRole("dialog").getByRole("button", { name: /save/i }).click();
  await expect(page.getByRole("button", { name: "Change photo" })).toBeVisible();
  await page.getByLabel(/^About you/).fill("Learning to throw pots.");
  const weekly = page.getByLabel(/^Email me a weekly summary/);
  await expect(weekly).not.toBeChecked();
  await weekly.check();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByRole("button", { name: "Handmade", exact: true }).click();
  const row = page.locator(".person-row", { hasText: maker.username });
  await row.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(row.getByRole("button", { name: "Following" })).toBeVisible();
  await page.getByRole("button", { name: "Go to your feed" }).click();
  await expect(card(page, words)).toBeVisible();

  await page.goto("/settings?s=notifications");
  await expect(page.getByRole("radio", { name: "Weekly" })).toBeChecked();
  await nav(page, "Profile");
  await expect(page.getByText("Learning to throw pots.")).toBeVisible();
  await page.getByRole("button", { name: "Create a post" }).click();
  await expect(page.getByRole("dialog", { name: "Create" })).toBeVisible();
});

test("joining from a post goes back to it after the welcome steps", async ({ visit }) => {
  const author = await signUp("author");
  const post = await author.words(`Join me ${unique("j")}`);
  const page = await visit();
  await page.goto(`/p/${post.id}`);
  await page.locator(".tp-focus").getByRole("button", { name: "Like", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Email", { exact: true }).fill(`${unique("bo")}@test.com`);
  await page.getByLabel("Username", { exact: true }).fill(unique("bo"));
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByRole("heading", { name: "Follow a few people" }).waitFor();
  await page.getByRole("button", { name: /Skip for now|Look around/ }).click();
  await expect(page).toHaveURL(`/p/${post.id}`);
});

test("following someone fills a nearly empty feed without reloading", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  // Shares a friend with the reader, so they're suggested first.
  const friend = await signUp("friend");
  await friend.follow(author);
  await reader.follow(friend);
  const words = `Fills up ${unique("e")}`;
  await author.words(words);
  const page = await visit(reader);
  await page.goto("/");
  const suggested = page.locator(".suggest-card", { hasText: author.username });
  await suggested.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(card(page, words)).toBeVisible();
  await expect(suggested, "the suggestions stay put").toBeVisible();
});

test("coming back: new posts are offered, and the feed says where they end", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  await reader.follow(author);
  const before = `Before ${unique("b")}`;
  await author.words(before);
  const page = await visit(reader);
  await page.clock.install();
  await page.goto("/");
  await expect(card(page, before)).toBeVisible();
  const after = `After ${unique("a")}`;
  await author.words(after);
  const away = (state) => page.evaluate((s) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await away("hidden");
  await page.clock.fastForward("01:00:00");
  await away("visible");
  await page.getByRole("button", { name: "1 new post" }).click();
  await expect(card(page, after)).toBeVisible();
  const texts = page.locator("article.post-card:not(.ad-card), .seen-divider");
  await expect(texts.nth(0)).toContainText(after);
  await expect(texts.nth(1)).toHaveText("That's everything new since your last visit");
  await expect(texts.nth(2)).toContainText(before);
});
