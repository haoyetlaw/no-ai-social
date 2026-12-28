import { expect, signUp, test, unique } from "./support.js";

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
  await page.locator(".composer-input").fill("On my way");
  await page.locator(".composer-input").press("Enter");
  await expect(page.locator(".bubble", { hasText: "On my way" })).toBeVisible();
});
