import AxeBuilder from "@axe-core/playwright";
import { admin, expect, signUp, test } from "./support.js";

// Axe finds what a person using a screen reader or low vision would trip over: missing names
// and headings, too little contrast, and so on.
async function check(page, path) {
  await page.goto(path);
  await expect(page.getByRole("heading").first()).toBeAttached();
  await page.waitForLoadState("networkidle");
  // Pages fade in, and half-faded words have too little contrast.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
  const { violations } = await new AxeBuilder({ page })
    // Icon buttons say "Like, 12", not the bare "0" beside the icon when there are none.
    .disableRules(["label-content-name-mismatch"])
    .analyze();
  const found = violations.map((v) => `${v.id} (${v.help}): ${v.nodes.map((n) => n.html.slice(0, 160)).join("\n")}`);
  expect.soft(found, `${path} in ${await page.evaluate(() => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"))}`).toEqual([]);
}

for (const colorScheme of ["light", "dark"]) {
  test.describe(`accessible in ${colorScheme}`, () => {
    test.use({ contextOptions: { colorScheme } });
    test.setTimeout(90_000);

    test("for visitors", async ({ visit }) => {
      const ada = await signUp("ada");
      const post = await ada.photo("A hill at noon");
      const page = await visit();
      for (const path of ["/", "/login", "/signup", "/explore", "/reels", "/search", "/help", "/privacy", "/privacy?lang=ms", "/terms", `/p/${post.id}`, `/${ada.username}`]) await check(page, path);
    });

    test("for members", async ({ visit }) => {
      const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
      const post = await ada.words("Just words");
      await bob.follow(ada);
      const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
      await ada.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "Hello" });
      const page = await visit(bob);
      for (const path of ["/", "/welcome", "/activity", "/messages", `/messages/${chat.id}`, "/settings", "/settings?s=access", "/support", "/support/new", `/p/${post.id}`, `/${bob.username}`]) await check(page, path);
    });

    test("for the admin", async ({ visit }) => {
      await check(await visit(await admin()), "/admin");
    });
  });
}
