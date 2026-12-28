import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { card, CLIP, expect, nav, PHOTO, signUp, test } from "./support.js";

/* A connection that is slow, drops things, or isn't there. */

const bubbles = (page, text) => page.locator(".bubble", { hasText: text });
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
};
async function chatOf(ada, bob) {
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await ada.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "First" });
  return chat;
}
/** A PNG of coloured noise, big enough to get a smaller version. */
function bigPhoto(w = 1200, h = 900) {
  const rows = Buffer.alloc(h * (1 + w * 3));
  let n = 1;
  for (let i = 0; i < rows.length; i++) rows[i] = i % (1 + w * 3) ? (n = (n * 48271) % 2147483647) >> 8 : 0;
  const size = Buffer.alloc(13);
  size.writeUInt32BE(w, 0);
  size.writeUInt32BE(h, 4);
  size.set([8, 2], 8);
  const part = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), part("IHDR", size), part("IDAT", deflateSync(rows, { level: 1 })), part("IEND", Buffer.alloc(0))]);
}
async function upload(person, what, name, type) {
  const form = new FormData();
  form.append("file", new Blob([typeof what === "string" ? readFileSync(what) : what], { type }), name);
  return person.call("POST", "/media", form);
}

test("a post whose answer got lost is there once", async ({ visit }) => {
  const ada = await signUp("ada");
  const page = await visit(ada);
  const keys = [];
  await page.route("**/api/posts", async (route) => {
    keys.push(route.request().headers()["x-request-key"]);
    if (keys.length > 1) return route.continue();
    await route.fetch(); // the server has it
    await route.abort("connectionreset"); // but this phone never hears so
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: "Words" }).click();
  await box.locator("textarea").first().fill("Said once");
  await box.locator(".btn.primary", { hasText: "Post" }).click();
  await expect(page).toHaveURL(/\/p\//);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await page.goto(`/${ada.username}`);
  await expect(page.getByText("Said once")).toHaveCount(1);
});

test("messages written without a connection wait, and go out once in order", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await chatOf(ada, bob);
  const [a, b] = [await visit(ada), await visit(bob)];
  await b.goto(`/messages/${chat.id}`);
  await a.goto(`/messages/${chat.id}`);
  await send(a, "Before the tunnel");
  await expect(bubbles(b, "Before the tunnel")).toBeVisible();

  await a.context().setOffline(true);
  await expect(a.getByText("No connection")).toBeVisible();
  await send(a, "In the tunnel");
  await send(a, "Still in it");
  await expect(a.getByText("Waiting for a connection. It's sent by itself")).toBeVisible();
  // It goes on waiting while another page is open.
  await a.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Messages/ }).click();
  await a.context().setOffline(false);
  await expect(bubbles(b, "Still in it")).toBeVisible({ timeout: 30_000 });
  await expect(b.locator(".bubble").last()).toContainText("Still in it");
  await expect(bubbles(b, "In the tunnel")).toHaveCount(1);
  await expect(a.getByText("No connection")).toHaveCount(0);

  await a.locator(".conv", { hasText: bob.username }).click();
  await expect(bubbles(a, "Still in it")).toHaveCount(1);
  await expect(a.getByText("Waiting for a connection")).toHaveCount(0);
});

test("a message left waiting when the app closed asks before it goes out", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await chatOf(ada, bob);
  const page = await visit(ada);
  const cut = (route) => (route.request().method() === "POST" ? route.abort("connectionreset") : route.continue());
  await page.route(`**/api/conversations/${chat.id}/messages`, cut);
  await page.goto(`/messages/${chat.id}`);
  await send(page, "On my way");
  await expect(page.getByText("Waiting for a connection")).toBeVisible();
  await page.waitForTimeout(700);

  const phone = page.context();
  await page.close({ runBeforeUnload: false });
  const again = await phone.newPage();
  await again.goto("/messages");
  await expect(again.locator(".conv", { hasText: bob.username })).toContainText("Message not sent");
  await again.locator(".conv", { hasText: bob.username }).click();
  await expect(again.getByRole("alert").filter({ hasText: "Not sent" })).toBeVisible();
  await again.getByRole("button", { name: "Try again" }).click();
  await expect(again.getByText("Not sent")).toHaveCount(0);
  await expect(again.locator(".receipt.late")).toHaveCount(0);
  await again.reload();
  await expect(bubbles(again, "On my way")).toHaveCount(1);
  await expect(again.getByText("Not sent")).toHaveCount(0);
});

test("words nobody sent yet are there again", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await chatOf(ada, bob);
  const post = await bob.words("Ask me anything");
  const page = await visit(ada);
  await page.goto(`/messages/${chat.id}`);
  await expect(bubbles(page, "First")).toBeVisible();
  await page.locator(".composer-input").fill("Half a thou");
  await page.waitForTimeout(700);
  await page.goto(`/p/${post.id}`);
  await page.getByRole("textbox", { name: "Add a comment" }).fill("Why is the sky");
  await page.waitForTimeout(700);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toHaveValue("Why is the sky");
  await page.getByRole("textbox", { name: "Add a comment" }).press("Enter");
  await expect(page.locator(".comment-list")).toContainText("Why is the sky");
  await page.goto(`/messages/${chat.id}`);
  await expect(page.locator(".composer-input")).toHaveValue("Half a thou");
  await page.locator(".composer-input").press("Enter");
  await expect(bubbles(page, "Half a thou")).toBeVisible();
  await page.waitForTimeout(700);
  await page.reload();
  await expect(bubbles(page, "Half a thou")).toBeVisible();
  await expect(page.locator(".composer-input")).toHaveValue("");
});

test("a half-written post is offered again", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: "Words" }).click();
  await box.locator("textarea").first().fill("The bus was late, and then");
  await page.waitForTimeout(1000);
  const phone = page.context();
  await page.close({ runBeforeUnload: false });
  const again = await phone.newPage();
  await again.goto("/");
  await again.getByRole("status").filter({ hasText: "unfinished post: “The bus was late, and then”" }).getByRole("button", { name: "Carry on" }).click();
  await expect(again.getByRole("dialog", { name: "Create" }).locator("textarea").first()).toHaveValue("The bus was late, and then");
});

test("chats that can't load say so, instead of that there are none", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await chatOf(ada, bob);
  const page = await visit(ada);
  let cut = true;
  await page.route("**/api/conversations", (route) => (cut ? route.abort("connectionreset") : route.continue()));
  await page.goto(`/messages/${chat.id}`);
  await expect(page.getByRole("button", { name: "Try again" }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("No chats yet")).toHaveCount(0);
  await expect(page.getByText("This chat doesn't exist")).toHaveCount(0);
  cut = false;
  await page.getByRole("button", { name: "Try again" }).first().click();
  await expect(bubbles(page, "First")).toBeVisible();
});

test("a post the server was too busy for isn't called gone", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await ada.words("Still here");
  const page = await visit(ada);
  let busy = true;
  await page.route(`**/api/posts/${post.id}`, (route) => (busy ? route.fulfill({ status: 429, body: "" }) : route.continue()));
  await page.goto(`/p/${post.id}`);
  const again = page.getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("This post isn't here")).toHaveCount(0);
  busy = false;
  await again.click();
  await expect(page.getByRole("main").getByText("Still here")).toBeVisible();
});

test("a search that can't load says so, instead of that nothing matches", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const page = await visit(ada);
  let cut = true;
  await page.route("**/api/search/**", (route) => (cut ? route.abort("connectionreset") : route.continue()));
  await page.goto(`/search?q=${bob.username}`);
  const again = page.getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Nothing matches")).toHaveCount(0);
  cut = false;
  await again.click();
  await expect(page.getByRole("main").getByText(bob.username).first()).toBeVisible();
  await expect(again).toHaveCount(0);
});

test("when a part of the app doesn't arrive it tries again, then offers a button", async ({ page }) => {
  let cut = true;
  let asked = 0;
  await page.route(/\/assets\/app-[^/]+\.js$/, (route) => {
    asked++;
    return cut ? route.abort("connectionreset") : route.continue();
  });
  await page.goto("/", { waitUntil: "commit" });
  const again = page.locator(".boot").getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible({ timeout: 20_000 });
  expect(asked).toBeGreaterThan(2);
  cut = false;
  await again.click();
  await expect(page.locator(".guest-welcome")).toBeVisible();
});

test("using less data brings smaller files, and videos wait for a tap", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  await ada.follow(bob);
  const [clip, photo] = [await upload(bob, CLIP, "clip.mp4", "video/mp4"), await upload(bob, bigPhoto(), "photo.png", "image/png")];
  await bob.call("POST", "/posts", { kind: "photo", caption: "The harbour", media_ids: [photo.id] });
  await bob.call("POST", "/posts", { kind: "reel", caption: "The ferry", media_ids: [clip.id] });
  const page = await visit(ada);
  await page.goto("/settings?s=usage");
  await expect(page.getByText("Using full quality now")).toBeVisible();
  await page.getByRole("radio", { name: "Use less" }).click();
  await expect(page.getByText("Using less data now")).toBeVisible();
  const videos = [];
  page.on("request", (r) => /\/media\/videos\/[^/]+\.mp4/.test(r.url()) && videos.push(r.url()));
  await nav(page, "Home");
  const ferry = card(page, "The ferry");
  await expect(ferry.getByRole("button", { name: "Play video" })).toBeVisible();
  await expect(card(page, "The harbour").locator(".slide img")).toHaveAttribute("src", new RegExp(photo.variants.at(-1).url.split("?")[0]));
  await page.waitForTimeout(1000);
  expect(videos).toEqual([]);
  await ferry.getByRole("button", { name: "Play video" }).click();
  await expect.poll(() => ferry.locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0);
});

test("photos in comments come smaller too, and in full otherwise", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await ada.words("Show me your street");
  const photo = await upload(ada, bigPhoto(), "photo.png", "image/png");
  const top = await ada.call("POST", `/posts/${post.id}/comments`, { body: "Mine", media_id: photo.id });
  await ada.call("POST", `/posts/${post.id}/comments`, { body: "And at night", media_id: photo.id, parent_id: top.id });
  const page = await visit(ada);
  const shown = page.locator(".comment-img");
  const open = async () => {
    await page.goto(`/p/${post.id}`);
    await page.getByRole("button", { name: "View replies (1)" }).click();
    await expect(shown).toHaveCount(2);
  };
  await open();
  for (const img of await shown.all()) await expect(img).toHaveAttribute("src", new RegExp(photo.url.split("?")[0]));
  await page.evaluate(() => localStorage.setItem("human:data", "less"));
  await open();
  for (const img of await shown.all()) await expect(img).toHaveAttribute("src", new RegExp(photo.variants[0].url.split("?")[0]));
  await expect.poll(() => shown.first().evaluate((img) => img.naturalWidth)).toBe(800);
});

test("a story's photo waits for its picture before the time runs", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  await ada.follow(bob);
  const photo = await upload(bob, PHOTO, "photo.jpg", "image/jpeg");
  await bob.call("POST", "/stories", { media_id: photo.id });
  const page = await visit(ada);
  let arrive;
  const held = new Promise((r) => (arrive = r));
  await page.route(`**${photo.url.split("?")[0]}*`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: new RegExp(`${bob.username}.*story|story.*${bob.username}`, "i") }).first().click();
  const viewer = page.locator(".story-viewer");
  await page.waitForTimeout(6000);
  await expect(viewer).toBeVisible();
  arrive();
  await expect(viewer).toHaveCount(0, { timeout: 8000 });
});
