import { admin, card, expect, PHOTO, signUp, test, unique } from "./support.js";

test("follow someone, see their posts, then unfollow", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  const words = `Hello followers ${unique("p")}`;
  await author.words(words);
  const page = await visit(reader);
  await page.goto(`/${author.username}`);
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(page.getByRole("button", { name: "Following", exact: true })).toBeVisible();
  await expect(page.locator(".stats")).toContainText("1 follower");
  await page.goto("/");
  await expect(card(page, words)).toBeVisible();
  await page.goto(`/${author.username}`);
  await page.getByRole("button", { name: "Following", exact: true }).click();
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeVisible();
});

test("the bell on a profile tells you when they post", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  const page = await visit(reader);
  await page.goto(`/${author.username}`);
  const bell = page.getByRole("button", { name: `Tell me when ${author.username} posts` });
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeVisible();
  await expect(bell).toHaveCount(0);
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await bell.click();
  await expect(bell).toHaveAttribute("aria-pressed", "true");

  const words = `Ring ring ${unique("p")}`;
  await author.words(words);
  await page.goto("/activity");
  const row = page.locator(".notif", { hasText: words });
  await expect(row).toContainText(`${author.username} shared a new post.`);
  await row.getByRole("link", { name: /shared a new post/ }).click();
  await expect(page).toHaveURL(/\/p\//);

  await page.goto(`/${author.username}`);
  await bell.click();
  await expect(bell).toHaveAttribute("aria-pressed", "false");
});

test("quiet hours, whose activity pops up, and one post you've heard enough about", async ({ visit }) => {
  const [author, fan] = await Promise.all([signUp("author"), signUp("fan")]);
  const post = await author.words(`Busy ${unique("p")}`);
  await fan.call("POST", `/posts/${post.id}/comments`, { body: "First!" });
  const page = await visit(author);
  const me = () => author.call("GET", "/me");

  await page.goto("/settings?s=notifications");
  await page.locator("#set-quiet .switch").click();
  await expect.poll(async () => (await me()).quiet_from).toBe(22 * 60);
  expect((await me()).quiet_zone).toBe(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
  await page.getByLabel("To", { exact: true }).fill("06:30");
  await page.getByLabel("To", { exact: true }).blur();
  await expect.poll(async () => (await me()).quiet_to).toBe(6 * 60 + 30);
  await page.locator("#set-from").getByRole("radio", { name: "People I follow" }).click();
  await expect.poll(async () => (await me()).notify_from).toBe("following");

  await page.goto("/activity");
  const row = page.locator(".notif", { hasText: "First!" });
  await row.getByRole("button", { name: "Notification options" }).click();
  await page.getByRole("menuitem", { name: "Turn off notifications for this post" }).click();
  await expect(page.getByText("You won't hear about this post any more.")).toBeVisible();
  await fan.call("POST", `/posts/${post.id}/comments`, { body: "Second!" });
  await page.reload();
  await expect(row).toBeVisible();
  await expect(page.locator(".notif", { hasText: "Second!" })).toHaveCount(0);

  // The post's own menu knows, and turns it on again.
  await page.goto(`/p/${post.id}`);
  await page.locator(".post-menu").first().getByRole("button").click();
  await page.getByRole("menuitem", { name: "Turn on notifications for this post" }).click();
  await expect.poll(async () => (await author.call("GET", `/posts/${post.id}`)).alerts_off).toBe(false);
});

test("opening a post clears the number on the bell for it", async ({ visit }) => {
  const [author, fan] = await Promise.all([signUp("author"), signUp("fan")]);
  const [one, two] = [await author.words("One"), await author.words("Two")];
  await fan.call("POST", `/posts/${one.id}/like`);
  await fan.call("POST", `/posts/${two.id}/like`);
  const page = await visit(author);
  await page.goto(`/p/${one.id}`);
  await expect.poll(async () => (await author.call("GET", "/notifications/unread")).count).toBe(1);
  await expect(page.getByRole("link", { name: "Notifications, 1 new" }).first()).toBeAttached();
});

test("the link in an email summary asks before turning summaries off", async ({ visit }) => {
  const page = await visit(null);
  await page.goto("/unsubscribe?token=not-a-real-one");
  await expect(page.getByRole("heading", { name: "Turn off email summaries?" })).toBeVisible();
  await page.getByRole("button", { name: "Turn off" }).click();
  await expect(page.getByRole("alert")).toContainText("That link isn't complete");
});

test("a private account chooses who gets in", async ({ visit }) => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  const words = `For friends ${unique("s")}`;
  await hana.words(words);
  const mine = await visit(hana);
  await mine.goto("/settings?s=privacy");
  await mine.locator(".setting-row", { hasText: "Private account" }).locator(".switch").click();
  await expect.poll(async () => (await hana.call("GET", "/me")).is_private).toBe(true);

  const theirs = await visit(ivo);
  await theirs.goto(`/${hana.username}`);
  await expect(theirs.getByText("This account is private")).toBeVisible();
  await expect(theirs.getByText(words)).toHaveCount(0);
  await theirs.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(theirs.getByRole("button", { name: "Requested" })).toBeVisible();

  await mine.goto("/activity");
  await mine.locator(".notif", { hasText: ivo.username }).getByRole("button", { name: "Confirm" }).click();
  // "Accepted", until the list refreshes itself and says they follow you now.
  await expect(mine.locator(".notif", { hasText: ivo.username })).toContainText(/Accepted|started following you/);
  await theirs.reload();
  await expect(theirs.getByText(words)).toBeVisible();
});

test("blocking hides each from the other until it's undone", async ({ visit }) => {
  const [kai, lou] = await Promise.all([signUp("kai"), signUp("lou")]);
  const page = await visit(kai);
  await page.goto(`/${lou.username}`);
  await page.locator(".profile-head").getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Block" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Block", exact: true }).click();
  await expect(page.getByText(`You blocked ${lou.username}`)).toBeVisible();

  const other = await visit(lou);
  await other.goto(`/${kai.username}`);
  await expect(other.getByRole("heading", { name: "That account doesn't exist" })).toBeVisible();

  await page.getByRole("button", { name: "Unblock" }).first().click();
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeVisible();
});

test("likes, comments and follows arrive as notifications while you're here", async ({ visit }) => {
  const [author, fan] = await Promise.all([signUp("author"), signUp("fan")]);
  const post = await author.words("Notice me");
  const page = await visit(author);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  // The badge has to appear by itself, over the live connection.
  await page.waitForTimeout(1000);
  await fan.follow(author);
  await fan.call("POST", `/posts/${post.id}/like`);
  await fan.call("POST", `/posts/${post.id}/comments`, { body: "Noticed" });
  const bell = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Notifications" });
  await expect(bell.locator(".nav-badge")).toHaveText("3");
  await bell.click();
  await expect(page.locator(".notif")).toHaveCount(3);
  await expect(page.locator(".notif", { hasText: "Noticed" })).toBeVisible();
  await page.locator(".notif", { hasText: "liked your post" }).locator(".notif-text a").first().click();
  await expect(page).toHaveURL(`/p/${post.id}`);
});

test("add a story, watch it as a follower, and reply", async ({ visit }) => {
  const [mia, noa] = await Promise.all([signUp("mia"), signUp("noa")]);
  await noa.follow(mia);
  const page = await visit(mia);
  await page.goto("/");
  await page.getByRole("button", { name: "Add to your story" }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  const chooser = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Select from your device" }).click();
  await (await chooser).setFiles(PHOTO);
  await box.getByPlaceholder("Add a caption (optional)").fill("Morning light");
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByRole("button", { name: "Your story", exact: true })).toBeVisible();

  const other = await visit(noa);
  await other.goto("/");
  await other.getByRole("button", { name: `${mia.username}'s story, new` }).click();
  const viewer = other.getByRole("dialog", { name: `${mia.username}'s story` });
  await expect(viewer).toContainText("Morning light");
  await viewer.getByLabel(`Reply to ${mia.username}`).fill("Lovely");
  await viewer.getByRole("button", { name: "Send reply" }).click();
  await expect(other.getByRole("status").filter({ hasText: `Sent to ${mia.username}` })).toBeVisible();
  await other.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  await page.goto("/messages");
  await page.locator(".conv", { hasText: noa.username }).click();
  await expect(page.locator(".bubble", { hasText: "Lovely" })).toBeVisible();
});

test("report a post, and an admin removes it", async ({ visit }) => {
  const [author, reader, boss] = await Promise.all([signUp("author"), signUp("reader"), admin()]);
  const words = `Buy followers cheap ${unique("spam")}`;
  const post = await author.words(words);
  const page = await visit(reader);
  await page.goto(`/p/${post.id}`);
  await page.locator(".tp-focus").getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Report" }).click();
  await page.getByLabel("Spam").check();
  await page.getByRole("button", { name: "Submit report" }).click();
  await expect(page.getByText("Thanks for letting us know")).toBeVisible();

  const desk = await visit(boss);
  await desk.goto("/admin?tab=reports");
  const report = desk.locator(".report", { hasText: words });
  await report.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(report).toHaveCount(0);
  await page.goto(`/p/${post.id}`);
  await expect(page.getByRole("heading", { name: "This post isn't here" })).toBeVisible();
});

test("a menu stays with its button when the page moves, and closes once that's off the screen", async ({ visit }) => {
  const author = await signUp("author");
  for (let i = 0; i < 3; i++) await author.photo(`Picture ${i}`);
  const page = await visit(author);
  await page.goto("/");
  await expect(page.locator(".post-card").nth(1)).toBeVisible();
  // The browser tells the page about a scroll a moment after it's over, so after this tap.
  await page.evaluate(() => {
    window.scrollTo({ top: 40, behavior: "instant" });
    document.querySelector(".post-card .post-menu button").click();
  });
  const menu = page.getByRole("menu");
  const gap = () => page.evaluate(() => {
    const button = document.querySelector(".post-card .post-menu button").parentElement.getBoundingClientRect();
    const list = document.querySelector(".menu-list")?.getBoundingClientRect();
    return list && Math.round(Math.max(list.top - button.bottom, button.top - list.bottom));
  });
  await expect(menu).toHaveCSS("opacity", "1");
  await expect.poll(gap).toBe(6);
  // Something loads above the feed, and the browser scrolls to make up for some of it.
  await page.evaluate(() => {
    const late = document.createElement("div");
    late.style.height = "60px";
    document.querySelector(".post-card").before(late);
    window.scrollBy({ top: 30, behavior: "instant" });
  });
  await expect.poll(gap).toBe(6);
  await expect(menu).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await expect(menu).toHaveCount(0);
});
