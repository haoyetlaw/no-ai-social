import { expect, signUp, test } from "./support.js";

// Small and large tablets, both ways up, and an unfolded phone.
const SIZES = { "small tablet": [600, 960], "small tablet on its side": [962, 601], "unfolded phone": [673, 841], tablet: [800, 1280], "tablet on its side": [1280, 800] };

test("pages fit every tablet", async ({ visit }) => {
  test.slow();
  const [me, friend] = await Promise.all([signUp("tess"), signUp("friend")]);
  const post = await me.words("Kneading takes ten minutes.");
  await me.photo("Harbour at six");
  const chat = await me.call("POST", "/conversations", { usernames: [friend.username] });
  const page = await visit(me);
  for (const path of ["/", "/explore", "/search?q=harbour", "/activity", `/messages/${chat.id}`, `/${me.username}`, `/p/${post.id}`, "/settings", "/settings?s=notifications", "/help"]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    for (const [name, [width, height]] of Object.entries(SIZES)) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `${path} slides sideways on a ${name}` }).toBeLessThanOrEqual(0);
      await expect(page.getByRole("navigation", { name: "Main" }), `${path} on a ${name}`).toBeInViewport({ ratio: 0.99 });
    }
  }
});

test("a tablet on its side has room for a chat above the keyboard, and shows the list beside it", async ({ visit }) => {
  const [me, friend] = await Promise.all([signUp("tess"), signUp("friend")]);
  const chat = await me.call("POST", "/conversations", { usernames: [friend.username] });
  await friend.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "Harbour at six?" });
  const page = await visit(me);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/messages/${chat.id}`);
  const box = page.getByPlaceholder("Message…");
  await expect(box).toBeInViewport({ ratio: 1 });
  await expect(page.getByPlaceholder("Search chats and messages")).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 400 });
  await expect(box).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".bubble, .msg").filter({ hasText: "Harbour at six?" }).first()).toBeInViewport();
});
