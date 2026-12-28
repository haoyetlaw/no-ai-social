import { expect, signUp, test, unique } from "./support.js";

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
  // How the app looks on this device isn't about anyone.
  expect(left).toContain("human:theater");
});
