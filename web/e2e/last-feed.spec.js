import { expect, PASSWORD, signUp, test, unique } from "./support.js";

/** Holds the app's own questions to the server until `let()` is called. */
async function hold(page) {
  let open;
  const until = new Promise((r) => (open = r));
  await page.route(/\/api\/(me|feed\?.*)$/, async (route) => {
    await until;
    await route.continue().catch(() => {});
  });
  return { let: open };
}

test("the app opens with the last feed while it asks for the new one", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  await ida.follow(leo);
  const [first, second] = [`Morning swim ${unique("s")}`, `Evening swim ${unique("s")}`];
  await leo.words(first);
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(first)).toBeVisible();

  await leo.words(second);
  const server = await hold(page);
  await page.reload();
  await expect(page.getByText(first), "before the server says anything").toBeVisible();
  await expect(page.getByText("You're all caught up")).toHaveCount(0);
  await expect(page.getByText(second)).toHaveCount(0);
  server.let();
  await expect(page.getByText(second)).toBeVisible();
  await expect(page.getByText(first)).toHaveCount(1);
});

test("a post in the last feed is brought up to date once the server answers", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  await ida.follow(leo);
  const run = unique("s");
  const post = await leo.words(`Swim at sevn ${run}`);
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(`Swim at sevn ${run}`)).toBeVisible();
  await leo.call("PATCH", `/posts/${post.id}`, { caption: `Swim at seven ${run}` });
  await page.reload();
  await expect(page.getByText(`Swim at seven ${run}`)).toBeVisible();
  await expect(page.getByText(`Swim at sevn ${run}`)).toHaveCount(0);
});

test("new posts don't move what someone is already reading", async ({ visit, browserName }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  await ida.follow(leo);
  const run = unique("r");
  for (let i = 1; i <= 9; i++) await leo.words(`Lap ${i} ${run}\n\n${"up and down\n".repeat(12)}`);
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(`Lap 9 ${run}`)).toBeVisible();
  await leo.words(`Lap 10 ${run}`);
  const server = await hold(page);
  await page.reload();
  const lap = page.getByText(`Lap 5 ${run}`);
  // Safari's engine jumps back to the top when it finishes reloading, so scroll until it stays.
  await expect(async () => {
    await lap.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  }).toPass();
  // Its engine doesn't hold the page still when guessed heights turn out wrong, so there are none.
  const drawn = await page.locator(".post-card").first().evaluate((el) => getComputedStyle(el).contentVisibility);
  expect(drawn).toBe(browserName === "webkit" ? "visible" : "auto");
  const before = (await lap.boundingBox()).y;
  server.let();
  const more = page.getByRole("button", { name: "Show new posts" });
  await expect(more).toBeVisible();
  expect(Math.abs((await lap.boundingBox()).y - before)).toBeLessThan(80);
  await more.click();
  await expect(page.getByText(`Lap 10 ${run}`)).toBeVisible();
});

test("without a connection the last feed stays, and logging out deletes it", async ({ visit }) => {
  const ida = await signUp("ida");
  const words = `Only for Ida ${unique("w")}`;
  await ida.words(words);
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(words)).toBeVisible();
  await page.route(/\/api\//, (route) => route.abort());
  await page.reload();
  await expect(page.getByText(words)).toBeVisible();
  await expect(page.getByText("This is from your last visit")).toBeVisible();
  await page.unroute(/\/api\//);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
  const left = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(left).not.toContain(ida.username);
  expect(left).not.toContain(words);
  await page.goto("/");
  await expect(page.getByText("Everything here was made by a person.")).toBeVisible();
});

test("a session ended elsewhere leaves nothing behind", async ({ visit }) => {
  const ida = await signUp("ida");
  const words = `Only for Ida ${unique("w")}`;
  await ida.words(words);
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(words)).toBeVisible();
  await ida.call("POST", "/auth/logout-all");
  await page.goto("/");
  await expect(page.getByText("Everything here was made by a person.")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("dialog"), "nobody asked to join").toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(words);
});

test("logging out forgets searches and watched videos, also on pages not opened since", async ({ visit }) => {
  const ida = await signUp("ida");
  const words = unique("private search");
  const page = await visit(ida);
  await page.goto(`/search?q=${encodeURIComponent(words)}`);
  const kept = () => page.evaluate(() => JSON.stringify({ ...localStorage }));
  await expect.poll(kept).toContain(words);
  await page.evaluate(() => {
    localStorage.setItem("human:resume:some-video", "42");
    localStorage.setItem("hidden-suggestions", '["someone"]');
    localStorage.setItem("human.uploads", '{"mark":"some-upload"}');
    localStorage.setItem("human:theater", "1");
  });
  // A fresh start, so the code of the search page isn't there.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
  const left = await kept();
  expect(left).not.toContain(words);
  expect(left).not.toContain("some-video");
  expect(left).not.toContain("someone");
  expect(left).not.toContain("some-upload");
  // How the app looks on this device isn't about anyone.
  expect(left).toContain("human:theater");
});

/** Everything the app keeps on this device, as text. */
const onDevice = (page) =>
  page.evaluate(async () => {
    const all = [JSON.stringify({ ...localStorage })];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((done) => (indexedDB.open(name).onsuccess = (e) => done(e.target.result)));
      for (const store of db.objectStoreNames)
        all.push(JSON.stringify(await new Promise((done) => (db.transaction(store).objectStore(store).getAll().onsuccess = (e) => done(e.target.result)))));
      db.close();
    }
    return all.join();
  });
const logOut = (page) => page.getByRole("button", { name: "Log out", exact: true }).click();

test("logging out deletes unsent words, also when their page wasn't opened since", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  const chat = await ida.call("POST", "/conversations", { usernames: [leo.username] });
  const page = await visit(ida);
  await page.goto(`/messages/${chat.id}`);
  const words = unique("don't tell Leo");
  await page.locator(".composer-input").fill(words);
  await expect.poll(() => onDevice(page)).toContain(words);
  await page.goto("/settings");
  await logOut(page);
  await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
  await expect.poll(() => onDevice(page)).not.toContain(words);
});

test("logging out in one tab empties the others", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  const chat = await ida.call("POST", "/conversations", { usernames: [leo.username] });
  const said = unique("between us");
  await leo.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: said });
  const chatTab = await visit(ida);
  await chatTab.goto(`/messages/${chat.id}`);
  await expect(chatTab.locator(".bubble", { hasText: said })).toBeVisible();
  const words = unique("half a thought");
  const other = await chatTab.context().newPage();
  await other.goto("/settings");
  await expect(other.getByRole("button", { name: "Log out", exact: true })).toBeVisible();
  // Still in the box, and not written down yet, at the moment of logging out.
  await chatTab.locator(".composer-input").fill(words);
  await logOut(other);
  await expect(chatTab.getByText(said)).toHaveCount(0);
  await expect(chatTab.locator(".composer-input")).toHaveCount(0);
  await chatTab.waitForTimeout(700);
  expect(await onDevice(other)).not.toContain(words);
});

test("a tab of someone else doesn't go on as the new person", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  const hers = unique("Only for Ida");
  await ida.call("PATCH", "/me", { is_private: true });
  await ida.words(hers);
  const old = await visit(ida);
  await old.goto("/");
  await expect(old.getByText(hers)).toBeVisible();
  const page = await old.context().newPage();
  await page.goto("/settings");
  await logOut(page);
  // The page starts over by itself first.
  await expect(page.getByRole("link", { name: "Log in" }).first()).toBeVisible();
  await page.goto("/login");
  await page.getByLabel("Username or email").fill(leo.username);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("human.me"))?.username)).toBe(leo.username);
  await expect(old.getByText(hers)).toHaveCount(0);
  await expect(old.getByRole("link", { name: ida.username })).toHaveCount(0);
});

test("logging out without a connection is quick, and the server hears it later", async ({ visit }) => {
  const ida = await signUp("ida");
  const page = await visit(ida);
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Log out", exact: true })).toBeVisible();
  const works = () => ida.call("GET", "/me").then(() => true, () => false);
  await page.context().setOffline(true);
  await logOut(page);
  await expect(page.getByRole("button", { name: "Log out", exact: true })).toHaveCount(0);
  expect(await onDevice(page)).not.toContain(ida.username);
  expect(await works(), "the server doesn't know yet").toBe(true);
  await page.context().setOffline(false);
  await expect.poll(works, { timeout: 20_000 }).toBe(false);
});

test("a post that's gone leaves the last feed, also while someone is reading", async ({ visit }) => {
  const [ida, leo] = await Promise.all([signUp("ida"), signUp("leo")]);
  await ida.follow(leo);
  const run = unique("r");
  const posts = [];
  for (let i = 1; i <= 6; i++) posts.push(await leo.words(`Page ${i} ${run}\n\n${"up and down\n".repeat(12)}`));
  const page = await visit(ida);
  await page.goto("/");
  await expect(page.getByText(`Page 6 ${run}`)).toBeVisible();
  const server = await hold(page);
  await page.reload();
  await expect(async () => {
    await page.getByText(`Page 4 ${run}`).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  }).toPass();
  await leo.call("DELETE", `/posts/${posts[2].id}`);
  await leo.call("DELETE", `/posts/${posts[0].id}`);
  server.let();
  await expect(page.getByText(`Page 3 ${run}`)).toHaveCount(0);
  await expect(page.getByText(`Page 1 ${run}`)).toHaveCount(0);
  await expect(page.getByText(`Page 4 ${run}`)).toHaveCount(1);
  await expect(page.getByText(`Page 2 ${run}`)).toHaveCount(1);
});
