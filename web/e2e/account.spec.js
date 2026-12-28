import { expect, nav, PASSWORD, signUp, test, unique } from "./support.js";

test("sign up, log out and log back in", async ({ page }) => {
  const username = unique("nina");
  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(`${username}@test.com`);
  await page.getByLabel("Full name").fill("Nina Fox");
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();
  // The welcome steps, skipped.
  await expect(page.getByRole("heading", { name: "Welcome, Nina Fox" })).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(page.getByRole("heading", { name: "Follow a few people" })).toBeVisible();
  await page.getByRole("button", { name: /Skip for now|Look around/ }).click();
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();

  await nav(page, "Settings");
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Everything here was made by a person." })).toBeVisible();
  await page.getByRole("link", { name: "Log in" }).first().click();

  await page.getByLabel("Username or email").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await nav(page, "Profile");
  await expect(page).toHaveTitle(`Nina Fox (@${username}) · Human`);
});

test("sign-up and log-in mistakes are explained", async ({ page }) => {
  const taken = await signUp("taken");
  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(`${unique("other")}@test.com`);
  await page.getByLabel("Full name").fill("Someone");
  await page.getByLabel("Username", { exact: true }).fill(taken.username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();
  await expect(page.getByRole("alert")).toContainText(/taken|already/i);

  await page.goto("/login");
  await page.getByLabel("Username or email").fill(taken.username);
  await page.getByLabel("Password", { exact: true }).fill("not the password");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
});

test("a forgotten password can be replaced from the emailed link", async ({ page }) => {
  const kim = await signUp("kim");
  await page.goto("/login");
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByLabel("Email", { exact: true }).fill(kim.email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await page.getByRole("link", { name: "Open the reset link" }).click();
  await page.getByLabel("New password").fill("a-new-password");
  await page.getByLabel("Type it again").fill("a-new-password");
  await page.getByRole("button", { name: "Save and log in" }).click();
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(kim.call("POST", "/auth/login", { identifier: kim.username, password: PASSWORD })).rejects.toThrow(/401|400/);
});

test("confirming the email removes the reminder", async ({ visit }) => {
  const page = await visit(await signUp("vera"));
  await page.goto("/");
  const reminder = page.locator(".verify-bar");
  await reminder.getByRole("button", { name: "Send link" }).click();
  await reminder.getByRole("link", { name: "open the link" }).click();
  await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
  await page.getByRole("link", { name: "Back to Human" }).click();
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(reminder).toHaveCount(0);
});

test("profile changes show on the profile, and last", async ({ visit }) => {
  const leo = await signUp("leo");
  const page = await visit(leo);
  await page.goto("/settings?s=profile");
  await page.getByLabel("Name", { exact: true }).fill("Leo Marsh");
  await page.getByLabel(/^Bio/).fill("Draws boats.");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("✓ Saved")).toBeVisible();
  await page.getByRole("link", { name: "View profile" }).click();
  await expect(page.getByText("Draws boats.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("Leo Marsh", { exact: true })).toBeVisible();
});

test("changing the password works with the right old one only", async ({ visit }) => {
  const mo = await signUp("mo");
  const page = await visit(mo);
  await page.goto("/settings?s=account");
  await page.getByRole("button", { name: /^Password/ }).click();
  await page.getByLabel("Current password").fill("wrong-password");
  await page.getByLabel("New password").fill("another-password");
  await page.getByLabel("Type it again").fill("another-password");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.locator(".cred-body .error")).toBeVisible();
  await page.getByLabel("Current password").fill(PASSWORD);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.locator(".cred-body .error")).toHaveCount(0);
  await expect(async () => {
    await mo.call("POST", "/auth/login", { identifier: mo.username, password: "another-password" });
  }).toPass({ timeout: 5000 });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign-in details" }), "this browser stays signed in").toBeVisible();
});

test("logging out before the keys for private chats are ready asks for nothing", async ({ visit }) => {
  const page = await visit(await signUp("ann"));
  let arrive;
  const held = new Promise((r) => (arrive = r));
  let asked = false;
  await page.route(/\/assets\/[^/]*sodium[^/]*\.js$/, async (route) => {
    asked = true;
    await held;
    await route.continue();
  });
  await page.goto("/settings");
  await expect.poll(() => asked).toBe(true);
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
  arrive();
  await page.waitForTimeout(1500);
  await expect(page.getByRole("dialog", { name: "Join Human" })).toHaveCount(0);
});

test("the next person on the same browser doesn't see the last one's feed", async ({ visit }) => {
  const [ann, ben] = await Promise.all([signUp("ann"), signUp("ben")]);
  const secret = `Only for Ann ${unique("x")}`;
  await ann.words(secret);
  const page = await visit(ann);
  await page.goto("/");
  await expect(page.getByText(secret)).toBeVisible();
  await nav(page, "Settings");
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("link", { name: "Log in" }).first().click();
  await page.getByLabel("Username or email").fill(ben.username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  // Home, not the settings page Ann left.
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your feed is empty" }).or(page.locator("article.post-card").first())).toBeVisible();
  await expect(page.getByText(secret)).toHaveCount(0);
});

test("deleting an account takes it and its posts away", async ({ visit }) => {
  const gus = await signUp("gus");
  const post = await gus.words("Goodbye soon");
  const page = await visit(gus);
  await page.goto("/settings?s=data");
  await page.getByRole("button", { name: "Delete my account…" }).click();
  await page.getByLabel(/to confirm/).fill(gus.username);
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("button", { name: "Delete forever" }).click();
  await expect(page.getByRole("heading", { name: "Everything here was made by a person." })).toBeVisible();
  await page.goto(`/p/${post.id}`);
  await expect(page.getByRole("heading", { name: "This post isn't here" })).toBeVisible();
  await page.goto(`/${gus.username}`);
  await expect(page.getByRole("heading", { name: "That account doesn't exist" })).toBeVisible();
});

test("sign-up keeps out under-13s and asks under-18s for a parent", async ({ page }) => {
  const year = new Date().getFullYear();
  const username = unique("teen");
  await page.goto("/signup");
  await page.getByLabel("Email", { exact: true }).fill(`${username}@test.com`);
  await page.getByLabel("Full name").fill("Teen");
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  const send = page.getByRole("button", { name: "Sign up" });
  const guardian = page.getByLabel(/My parent or guardian/);

  await page.getByLabel("Country").selectOption("AU");
  await page.getByLabel("Birthday").fill(`${year - 9}-01-01`);
  await send.click();
  await expect(page.getByRole("alert")).toContainText("at least 16 to use Human in your country");
  await page.getByLabel("Country").selectOption("MY");
  await send.click();
  await expect(page.getByRole("alert")).toContainText("at least 13");

  await page.getByLabel("Birthday").fill(`${year - 15}-01-01`);
  await expect(guardian).not.toBeChecked();
  await send.click();
  await expect(page.getByRole("alert")).toContainText("parent or guardian");
  await guardian.check();
  await send.click();
  await expect(page.getByRole("heading", { name: "Welcome, Teen" })).toBeVisible();
});

test("someone under 18 starts with safer settings", async ({ visit }) => {
  const teen = await signUp("tia", { birth_date: `${new Date().getFullYear() - 15}-01-01`, country: "MY", guardian_ok: true });
  const [uma, art] = [await signUp("uma"), `Life drawing ${unique("x")}`];
  await teen.follow(uma);
  const post = await uma.words(art);
  const page = await visit(teen);
  await page.goto("/");
  const safer = page.getByRole("region", { name: "Your account is set up to be safer" });
  await expect(page.getByText(art)).toBeVisible();
  await safer.getByRole("button", { name: "Got it" }).click();
  await expect(safer).toBeHidden();

  // The author marks the post, and it's gone for the teenager.
  const hers = await visit(uma);
  await hers.goto(`/p/${post.id}`);
  await hers.locator(".post-menu").first().getByRole("button").first().click();
  await hers.getByRole("menuitem", { name: "Edit" }).click();
  await hers.locator("label", { hasText: "Only show it to adults" }).locator(".switch").click();
  await hers.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(hers.getByText("Adults only")).toBeVisible();
  await page.goto(`/p/${post.id}`);
  await expect(page.getByRole("heading", { name: "This post isn't here" })).toBeVisible();

  await page.goto("/settings?s=privacy");
  const calls = page.getByRole("radiogroup", { name: "Who can call you" });
  await expect(calls.getByRole("radio", { name: "People I follow" })).toBeChecked();
  await expect(calls.getByRole("radio", { name: "Everyone" })).toHaveCount(0);
  await expect(page.getByLabel("Private account")).toBeChecked();
  await page.getByRole("link", { name: "How to stay safe" }).click();
  await expect(page.getByRole("heading", { name: "How do teenagers stay safe on Human?" })).toBeVisible();
});

test("report and block someone from a chat", async ({ visit }) => {
  const [ana, bo] = [await signUp("ana"), await signUp("bo")];
  const { id } = await ana.call("POST", "/conversations", { usernames: [bo.username] });
  const page = await visit(ana);
  await page.goto(`/messages/${id}`);
  await page.getByRole("button", { name: "Chat details" }).first().click();
  await page.getByRole("button", { name: `Report ${bo.username}` }).click();
  await page.getByLabel("Harm to someone under 18").check();
  await page.getByRole("button", { name: "Submit report" }).click();
  await expect(page.getByRole("link", { name: "Free helplines and advice" })).toBeVisible();
  await page.getByRole("button", { name: `Block ${bo.username}` }).last().click();
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await expect.poll(async () => (await ana.call("GET", "/me/blocked")).map((u) => u.username)).toEqual([bo.username]);
});

test("an account without a birthday is asked for it first", async ({ visit }) => {
  const ana = await signUp("ana");
  const theirs = await visit(ana);
  // Test servers don't ask, so answer as a real one would until the birthday is saved.
  let saved = false;
  await theirs.route("**/api/me", async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), needs_birthday: !saved } });
  });
  await theirs.route("**/api/me/birthday", async (route) => {
    saved = true;
    await route.continue();
  });
  await theirs.goto("/");
  await expect(theirs.getByRole("heading", { name: "When were you born?" })).toBeVisible();
  await theirs.getByRole("link", { name: "privacy policy" }).click();
  await expect(theirs.getByRole("heading", { name: "Privacy policy" })).toBeVisible();
  await theirs.goto("/");
  await theirs.getByLabel("Birthday").fill("1990-02-03");
  await theirs.getByLabel("Country").selectOption("Malaysia");
  await theirs.getByRole("button", { name: "Continue" }).click();
  await expect(theirs.getByRole("button", { name: "Add to your story" })).toBeVisible();
});

test("visitors can read the terms and the privacy policy in both languages", async ({ page }) => {
  await page.goto("/terms");
  await expect(page.getByRole("heading", { name: "Terms of use" })).toBeVisible();
  await page.getByRole("article").getByRole("link", { name: "privacy policy" }).click();
  await page.getByRole("link", { name: "Baca dalam Bahasa Malaysia" }).click();
  await expect(page.getByRole("heading", { name: "Dasar privasi" })).toBeVisible();
  await expect(page).toHaveTitle("Dasar privasi · Human");
});

test("parts of the app that can't be fetched say so, and work on the next try", async ({ visit }) => {
  const page = await visit(await signUp("una"));
  const parts = /\/assets\/(CreatePost|Help)-.*\.js/;
  // What the server says about files from before its last update.
  await page.route(parts, (route) => route.fulfill({ status: 404, headers: { "Cache-Control": "no-store" } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator(".toast")).toContainText("That couldn't open");
  await nav(page, "Help and support");
  await expect(page.getByText("This page couldn't load")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

  await page.unroute(parts);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /Create|New/ })).toBeVisible();
});
