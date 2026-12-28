import { readFileSync } from "node:fs";
import { expect, PHOTO, signUp, test } from "./support.js";

const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
};

test("start a chat from a profile, and talk both ways", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const a = await visit(ada);
  const b = await visit(bob);
  await a.goto(`/${bob.username}`);
  await a.getByRole("button", { name: "Message", exact: true }).click();
  await expect(a).toHaveURL(/\/messages\/.+/);
  await b.goto("/");
  await expect(b.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await send(a, "Are you around?");
  await expect(bubble(a, "Are you around?")).toBeVisible();

  const inbox = b.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Messages" });
  await expect(inbox.locator(".nav-badge")).toHaveText("1");
  await inbox.click();
  await b.locator(".conv", { hasText: ada.username }).click();
  await expect(bubble(b, "Are you around?")).toBeVisible();
  await send(b, "Just got in");
  await expect(bubble(a, "Just got in")).toBeVisible();
  await expect(inbox.locator(".nav-badge")).toHaveCount(0);
  await a.reload();
  await expect(bubble(a, "Just got in")).toBeVisible();
});

test("nothing sent while the app is still connecting goes missing", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await ada.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "First" });
  const b = await visit(bob);
  let connect;
  const held = new Promise((r) => (connect = r));
  await b.route("**/api/ws/ticket", async (route) => {
    await held;
    await route.continue();
  });
  await b.goto(`/messages/${chat.id}`);
  await expect(bubble(b, "First")).toBeVisible();
  await expect(b.locator(".conv", { hasText: ada.username })).toContainText("First");
  await ada.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "Second" });
  await ada.follow(bob);
  connect();
  await expect(bubble(b, "Second")).toBeVisible();
  await expect(b.locator(".conv", { hasText: ada.username })).toContainText("Second");
  await expect(b.getByRole("link", { name: "Notifications" }).locator(".nav-badge")).toHaveText("1");
});

test("make a group, and everyone gets the message", async ({ visit }) => {
  const [ada, bob, cat] = await Promise.all([signUp("ada"), signUp("bob"), signUp("cat")]);
  const a = await visit(ada);
  await a.goto("/messages");
  await a.getByRole("button", { name: "New group" }).first().click();
  const box = a.getByRole("dialog", { name: "New group" });
  for (const p of [bob, cat]) {
    await box.getByPlaceholder("Search name or @username").fill(p.username);
    await box.locator(".person", { hasText: p.username }).click();
  }
  await box.getByPlaceholder("Name the group (optional)").fill("Allotment");
  await box.getByRole("button", { name: "Create group with 2" }).click();
  await expect(a.locator(".thread-head")).toContainText("Allotment");
  await send(a, "Beans are up");
  await expect(bubble(a, "Beans are up")).toBeVisible();
  for (const p of [bob, cat]) {
    const page = await visit(p);
    await page.goto("/messages");
    await page.locator(".conv", { hasText: "Allotment" }).click();
    await expect(page.locator(".thread-head")).toContainText("Allotment");
  }
});

test("the message box stays on screen under the banners", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const page = await visit(ada);
  await page.route("**/api/site", (route) => route.fulfill({ json: { announcement: "Back in ten minutes" } }));
  await page.goto(`/messages/${chat.id}`);
  await expect(page.locator(".announce-bar")).toBeVisible();
  await expect(page.locator(".composer-input")).toBeInViewport({ ratio: 1 });
});

test("a long encrypted chat opens again after a reload", async ({ visit }) => {
  const [ada, bob, cat] = await Promise.all([signUp("ada"), signUp("bob"), signUp("cat")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username, cat.username], title: "Allotment" });
  const a = await visit(ada);
  const b = await visit(bob);
  const c = await visit(cat);
  // Every browser needs a key before the chat can be encrypted.
  for (const page of [a, b, c]) await page.goto(`/messages/${chat.id}`);
  for (const page of [a, b]) await expect(page.locator(".e2ee-note.on")).toBeVisible();
  for (let i = 1; i <= 12; i++) {
    await send(a, `Line ${i}.`);
    await expect(bubble(a, `Line ${i}.`)).toBeVisible();
  }
  // "Ada removed Cat" isn't encrypted, so the chat list doesn't fetch the keys ahead of the messages.
  await ada.call("DELETE", `/conversations/${chat.id}/members/${cat.username}`);
  await expect(b.locator(".sys-msg", { hasText: "removed" })).toBeVisible();

  // On a slow connection every message is waiting for the keys at the same time.
  let asked = 0;
  await b.route("**/keys", async (route) => {
    asked++;
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await b.reload();
  for (let i = 1; i <= 12; i++) await expect(bubble(b, `Line ${i}.`)).toBeVisible();
  await expect(b.locator(".e2ee-failed")).toHaveCount(0);
  expect(asked, "the keys are fetched once or twice, not once per message").toBeLessThan(5);
});

test("a reply typed in a phone's notification is sent encrypted, without the app open", async ({ visit }) => {
  const [ana, ben] = await Promise.all([signUp("ana"), signUp("ben")]);
  const chat = await ana.call("POST", "/conversations", { usernames: [ben.username] });
  const [a, b] = [await visit(ana), await visit(ben)];
  // Both have opened the chat once, so both have a key.
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await expect.poll(() => ben.call("GET", `/conversations/${chat.id}/keys`).then((k) => k.end_to_end)).toBe(true);
  await a.goto("/");

  // What the app's ReplyService gives the page.
  await a.addInitScript((id) => {
    const waiting = [{ chat: id, text: "On my way" }, { chat: "00000000-0000-0000-0000-000000000000", text: "Nobody there" }];
    window.told = [];
    window.HumanReply = {
      next: () => (waiting.length ? JSON.stringify(waiting[0]) : ""),
      done: (sent) => window.told.push([waiting.shift().text, sent]),
      finished: () => window.told.push("finished"),
    };
  }, chat.id);
  await a.goto("/reply.html");
  await expect.poll(() => a.evaluate(() => window.told)).toEqual([["On my way", true], ["Nobody there", false], "finished"]);
  await expect(b.locator("section").getByText("On my way")).toBeVisible();
  const { items } = await ben.call("GET", `/conversations/${chat.id}/messages`);
  expect(items[0].encrypted).toBe(true);
  expect(items[0].body).toBe("");
});

test("Enter that picks a word on a Chinese keyboard doesn't send the message", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  const box = a.locator(".composer-input");
  await box.fill("ni hao");
  await box.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await box.dispatchEvent("keydown", { key: "Enter", keyCode: 229 }); // Safari
  await expect(box).toHaveValue("ni hao");
  await expect(a.locator(".bubble")).toHaveCount(0);
  await box.fill("你好");
  await box.press("Enter");
  await expect(bubble(a, "你好")).toBeVisible();
  await expect(box).toHaveValue("");
});

test("someone who opens the chat while yours was offline is encrypted with, and read", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const a = await visit(ada);
  // Bob's new key is announced over a connection Ada's page doesn't have yet.
  let down = true;
  await a.route("**/api/ws/ticket", (route) => (down ? route.abort("connectionreset") : route.continue()));
  await a.goto(`/messages/${chat.id}`);
  await expect(a.getByText("Not end-to-end encrypted yet")).toBeVisible();
  const b = await visit(bob);
  await b.goto(`/messages/${chat.id}`);
  await expect(b.locator(".e2ee-note.on")).toBeVisible();
  // Sent before Ada's page heard of it.
  await send(a, "Did you get in?");
  await expect(bubble(b, "Did you get in?")).toBeVisible();
  await expect(b.locator(".not-e2ee")).toHaveCount(0);
  down = false;
  await expect(a.locator(".e2ee-note.on")).toBeVisible({ timeout: 25_000 });
  await send(b, "Just now");
  await expect(bubble(a, "Just now")).toBeVisible();
});

/** Two people in a chat that is already encrypted: both have opened Messages. */
async function encryptedChat(visit) {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const pages = [];
  for (const p of [ada, bob]) {
    const page = await visit(p);
    const made = page.waitForResponse((r) => r.url().endsWith("/api/e2ee/devices") && r.request().method() === "POST" && r.ok());
    await page.goto("/messages");
    await made;
    pages.push(page);
  }
  return { ada, bob, chat, a: pages[0], b: pages[1] };
}

test("a post shared into an encrypted chat is sealed, and opens for the other person", async ({ visit }) => {
  const { ada, bob, chat, a, b } = await encryptedChat(visit);
  const post = await ada.words("Rye bread, day three");
  await b.goto(`/messages/${chat.id}`);
  await a.goto(`/p/${post.id}`);
  await a.getByRole("button", { name: "Share", exact: true }).first().click();
  const sheet = a.getByRole("dialog", { name: "Share" });
  await sheet.getByPlaceholder("Search people").fill(bob.username);
  await sheet.locator(".share-person", { hasText: "Bob" }).click();
  await sheet.getByPlaceholder("Add a message…").fill("Look at this crust");
  await sheet.getByRole("button", { name: "Send", exact: true }).click();
  await expect(b.locator(".shared-post")).toContainText("Rye bread, day three");
  await expect(bubble(b, "Look at this crust")).toBeVisible();
  await expect(b.locator(".not-e2ee")).toHaveCount(0);

  const { items } = await bob.call("GET", `/conversations/${chat.id}/messages`);
  expect(items.map((m) => [m.kind, m.encrypted])).toEqual([["text", true], ["post", true]]);
  expect(JSON.stringify(items)).not.toContain(post.id);
  // Counted after the messages went out.
  await expect.poll(async () => (await ada.call("GET", `/posts/${post.id}`)).share_count).toBe(1);

  // The sender's own copy opens after a reload too, and a deleted post is gone from the chat.
  await a.goto(`/messages/${chat.id}`);
  await expect(a.locator(".shared-post")).toContainText("Rye bread, day three");
  await ada.call("DELETE", `/posts/${post.id}`);
  await b.reload();
  await expect(b.getByText("This post is unavailable")).toBeVisible();
});

test("reactions in an encrypted chat are sealed, next to readable ones from before", async ({ visit }) => {
  const { ada, bob, chat, a, b } = await encryptedChat(visit);
  const old = await ada.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "From before" });
  await bob.call("PUT", `/messages/${old.id}/reaction`, { emoji: "🔥" });
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await expect(a.locator(`#msg-${old.id} .reaction-chip`)).toHaveText("🔥");
  await send(a, "Dinner at eight?");
  await bubble(b, "Dinner at eight?").dblclick();
  const chip = (page) => page.locator(".msg", { hasText: "Dinner at eight?" }).locator(".reaction-chip");
  await expect(chip(b)).toHaveText("❤️");
  await expect(chip(a)).toHaveText("❤️");

  const { items } = await ada.call("GET", `/conversations/${chat.id}/messages`);
  const [r] = items[0].reactions;
  expect([r.username, r.emoji, r.encrypted]).toEqual([bob.username, "", true]);

  await a.reload();
  await expect(chip(a)).toHaveText("❤️");
  await chip(b).click();
  await expect(chip(a)).toHaveCount(0);
});

test("a reply to a story doesn't tell the server which story", async ({ visit }) => {
  const { ada, bob, chat, a, b } = await encryptedChat(visit);
  await ada.follow(bob);
  const form = new FormData();
  form.append("file", new Blob([readFileSync(PHOTO)], { type: "image/jpeg" }), "photo.jpg");
  const media = await bob.call("POST", "/media", form);
  await bob.call("POST", "/stories", { media_id: media.id });
  await a.goto("/");
  await a.getByRole("button", { name: new RegExp(bob.username) }).first().click();
  await a.locator(".story-viewer input").fill("Where is this?");
  await a.locator(".story-viewer input").press("Enter");
  await b.goto(`/messages/${chat.id}`);
  await expect(bubble(b, "Where is this?")).toBeVisible();
  await expect(b.locator(".story-ref img")).toBeVisible();
  await expect(b.locator(".story-ref")).toContainText("Replied to your story");
  const { items } = await bob.call("GET", `/conversations/${chat.id}/messages`);
  expect(items.map((m) => [m.encrypted, m.story])).toEqual([[true, null]]);
});

test("the chat's details say what the server can still see", async ({ visit }) => {
  const { chat, a } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await a.getByRole("button", { name: "Chat details" }).last().click();
  await a.getByText("What our server can still see").click();
  await expect(a.getByText("Which message someone replies or reacts to.")).toBeVisible();
});
