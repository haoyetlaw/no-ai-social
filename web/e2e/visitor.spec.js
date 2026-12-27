import { admin, expect, signUp, test, unique } from "./support.js";

test("a visitor can look around, and is asked to join to take part", async ({ visit }) => {
  const author = await signUp("author");
  const post = await author.words(`Open to all ${unique("v")}`);
  const page = await visit();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Everything here was made by a person." })).toBeVisible();
  await expect(page.locator("article.post-card").first()).toBeVisible();
  await page.goto(`/p/${post.id}`);
  await page.locator(".tp-focus").getByRole("button", { name: "Like", exact: true }).click();
  const join = page.getByRole("dialog");
  await expect(join).toContainText(/like posts/i);
  await page.keyboard.press("Escape");
  await expect(join).toHaveCount(0);
});

test("logging in returns to the page that needed it", async ({ visit }) => {
  const zed = await signUp("zed");
  const page = await visit();
  await page.goto("/settings?s=privacy");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("Username or email").fill(zed.email);
  await page.getByLabel("Password", { exact: true }).fill("password123");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\?s=privacy$/);
  await expect(page.getByRole("heading", { name: "Privacy", exact: true })).toBeVisible();
});

test("help articles open, and a question can be sent", async ({ visit }) => {
  const page = await visit(await signUp("hugo"));
  await page.goto("/help");
  await page.locator(".faq summary").first().click();
  await page.getByRole("link", { name: "Open as a page" }).first().click();
  await expect(page).toHaveURL(/\/help\/.+/);
  await expect(page.locator("main h1")).toBeVisible();
  await page.goto("/support/new");
  await page.getByText("Something's broken").click();
  await page.getByPlaceholder(/For example/).fill("My photo is sideways");
  await page.getByPlaceholder(/What did you try/).fill("I posted it from my phone and it lies on its side.");
  await page.getByRole("button", { name: "Send to support" }).click();
  await expect(page).toHaveURL(/\/support\/(?!new)/);
  await expect(page.getByRole("main")).toContainText("My photo is sideways");
});

test("every admin section opens", async ({ visit }) => {
  const page = await visit(await admin());
  await page.goto("/admin");
  const areas = page.getByRole("navigation", { name: "Admin areas" }).getByRole("button");
  await expect(areas).toHaveText([/Overview/, /Support/, /Moderation/, /People/, /Site/]);
  let opened = 0;
  for (const area of await areas.all()) {
    await area.click();
    await expect(area).toHaveAttribute("aria-current", "true");
    await page.waitForLoadState("networkidle");
    const tabs = page.getByRole("tablist", { name: "Admin sections" }).getByRole("tab");
    for (const tab of await tabs.all()) {
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await page.waitForLoadState("networkidle");
      opened++;
    }
  }
  expect(opened).toBe(13);
});

test("an admin can ban someone, which signs them out", async ({ visit }) => {
  const [boss, troll] = await Promise.all([admin(), signUp("troll")]);
  const theirs = await visit(troll);
  await theirs.goto("/");
  await expect(theirs.getByRole("button", { name: "Add to your story" })).toBeVisible();
  const page = await visit(boss);
  await page.goto(`/admin?user=${troll.username}`);
  const row = page.locator("tr", { hasText: troll.username });
  await row.getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "Warn, suspend or ban" }).click();
  const decide = page.getByRole("dialog", { name: `Decide about @${troll.username}` });
  await decide.getByLabel("Ban").check();
  await decide.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(row).toContainText("Banned");
  await theirs.reload();
  await expect(theirs.getByRole("link", { name: "Log in" }).first()).toBeVisible();
});
