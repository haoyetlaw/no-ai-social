/** What could make a private chat readable for the server, lose or double a message, or lock someone out of it. */
import { readFileSync } from "node:fs";
import { encryptedChat, expect, PHOTO, signUp, test } from "./support.js";

const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
};
const messagesOf = async (person, chat) => (await person.call("GET", `/conversations/${chat.id}/messages`)).items;
const removeKeys = async (person) => {
  for (const d of (await person.call("GET", "/e2ee/devices")).items) await person.call("DELETE", `/e2ee/devices/${d.id}`);
};
/** The server gets what's sent to `path`, but its answers never arrive. Returns how to end that. */
async function loseAnswers(page, path) {
  let lost = true;
  await page.route(path, async (route) => {
    if (!lost || route.request().method() !== "POST") return route.fallback();
    await route.fetch().catch(() => {});
    await route.abort("connectionreset").catch(() => {});
  });
  return () => (lost = false);
}
/** Holds back the first request to `path`. Resolves once it's there, with how to let it go. */
function holdFirst(page, path, method) {
  return new Promise((held) => {
    let first = true;
    page.route(path, async (route) => {
      if (!first || route.request().method() !== method) return route.fallback();
      first = false;
      await new Promise((go) => held(go));
      await route.continue();
    });
  });
}

test("a message on its way while the other person gets their key isn't sent readable", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  await expect(a.getByText("Not end-to-end encrypted yet")).toBeVisible();
  const held = holdFirst(a, `**/api/conversations/${chat.id}/messages`, "POST");
  await send(a, "The spare key is under the pot");
  const go = await held;
  const b = await visit(bob);
  await b.goto(`/messages/${chat.id}`);
  await expect(b.locator(".e2ee-note.on")).toBeVisible();
  go();
  await expect(bubble(b, "The spare key is under the pot")).toBeVisible();
  expect((await messagesOf(ada, chat)).map((m) => [m.encrypted, m.body])).toEqual([[true, ""]]);
});

test("a message sent before this browser has its own key waits for it", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const b = await visit(bob);
  await b.goto(`/messages/${chat.id}`);
  await expect(b.locator(".e2ee-note")).toBeVisible();
  const a = await visit(ada);
  const held = holdFirst(a, "**/api/e2ee/devices", "POST");
  await a.goto(`/messages/${chat.id}`);
  const go = await held;
  await send(a, "Third floor, left");
  await a.waitForTimeout(1500);
  expect(await messagesOf(ada, chat)).toEqual([]);
  go();
  await expect(bubble(b, "Third floor, left")).toBeVisible();
  expect((await messagesOf(ada, chat)).map((m) => [m.encrypted, m.body])).toEqual([[true, ""]]);
});

test("a reaction on its way while the other person gets their key isn't sent readable", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await bob.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body: "Moving in June" });
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  await expect(a.getByText("Not end-to-end encrypted yet")).toBeVisible();
  const held = holdFirst(a, "**/api/messages/*/reaction", "PUT");
  await bubble(a, "Moving in June").dblclick();
  const go = await held;
  const b = await visit(bob);
  await b.goto(`/messages/${chat.id}`);
  await expect(b.locator(".e2ee-note.on")).toBeVisible();
  go();
  await expect(b.locator(".reaction-chip")).toHaveText("❤️");
  expect((await messagesOf(ada, chat))[0].reactions.map((r) => [r.encrypted, r.emoji])).toEqual([[true, ""]]);
});

test("someone who only read an encrypted chat is asked before writing unencrypted", async ({ visit }) => {
  const { ada, bob, chat, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await send(b, "My new number is on the fridge");
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "on the fridge")).toBeVisible();
  await b.close();
  await removeKeys(bob);
  await expect(a.getByText("Not end-to-end encrypted yet")).toBeVisible();
  await send(a, "Got it, 4417");
  const box = a.getByRole("alertdialog", { name: "Send without encryption?" });
  await expect(box).toBeVisible();
  await box.getByRole("button", { name: "Cancel" }).click();
  await expect(a.locator(".composer-input")).toHaveValue("Got it, 4417");
  expect((await messagesOf(ada, chat)).filter((m) => m.body)).toEqual([]);
  // Once they say it's fine, it isn't asked for every message.
  await a.locator(".composer-input").press("Enter");
  await box.getByRole("button", { name: "Send anyway" }).click();
  await expect(bubble(a, "Got it, 4417")).toBeVisible();
  await a.reload();
  await send(a, "Thanks");
  await expect.poll(async () => (await messagesOf(ada, chat)).filter((m) => m.body).length).toBe(2);
});

test("a hiccup in the browser's storage doesn't cost anyone their key", async ({ visit }) => {
  const { ada, chat, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await a.goto(`/messages/${chat.id}`);
  await send(b, "Doctor on Tuesday, ten past nine");
  await expect(bubble(a, "Doctor on Tuesday")).toBeVisible();
  await a.addInitScript(() => {
    if (sessionStorage.getItem("hiccup")) return;
    sessionStorage.setItem("hiccup", "1");
    const real = IDBObjectStore.prototype.get;
    let failed = false;
    IDBObjectStore.prototype.get = function (key) {
      if (failed || !String(key).startsWith("device:")) return real.call(this, key);
      failed = true;
      throw new DOMException("Connection to Indexed Database server lost. Refresh the page to try again", "UnknownError");
    };
  });
  for (let i = 0; i < 2; i++) {
    await a.reload();
    await expect(a.locator(".e2ee-note.on")).toBeVisible();
    await expect(bubble(a, "Doctor on Tuesday")).toBeVisible();
  }
  expect((await ada.call("GET", "/e2ee/devices")).items).toHaveLength(1);
});

test("a tab whose key was removed gets a new one when you write, and so do the other tabs", async ({ visit }) => {
  const { ada, chat, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await a.goto(`/messages/${chat.id}`);
  const second = await a.context().newPage();
  await second.goto(`/messages/${chat.id}`);
  await send(b, "Seats 14 and 15");
  for (const page of [a, second]) await expect(bubble(page, "Seats 14 and 15")).toBeVisible();
  await removeKeys(ada);
  await expect(a.getByText("Not end-to-end encrypted yet")).toBeVisible();
  await send(a, "Aisle, please");
  await expect(bubble(b, "Aisle, please")).toBeVisible();
  await expect(a.getByRole("alertdialog")).toHaveCount(0);
  await send(b, "Done");
  for (const page of [a, second]) {
    await expect(bubble(page, "Done")).toBeVisible();
    await expect(bubble(page, "Seats 14 and 15")).toBeVisible();
    await expect(page.locator(".e2ee-failed")).toHaveCount(0);
  }
  expect((await messagesOf(ada, chat)).every((m) => m.encrypted)).toBe(true);
});

test("removing this browser's key without a connection keeps it", async ({ visit }) => {
  const { chat, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await send(b, "The code is 4417");
  await a.goto("/settings?s=sessions");
  await a.route("**/api/e2ee/devices/*", (route) => (route.request().method() === "DELETE" ? route.abort("connectionreset") : route.fallback()));
  const row = a.locator(".setting-row", { hasText: "This browser" }).filter({ has: a.getByRole("button", { name: "Remove" }) });
  await row.last().getByRole("button", { name: "Remove" }).click();
  await a.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(a.getByText("Can't reach the server")).toBeVisible();
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "The code is 4417")).toBeVisible();
});

test("a second tab doesn't call a message unsent that the first is still sending", async ({ visit }) => {
  const { chat, a, b } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  const held = holdFirst(a, `**/api/conversations/${chat.id}/messages`, "POST");
  await send(a, "Leaving now");
  const go = await held;
  const second = await a.context().newPage();
  await second.goto(`/messages/${chat.id}`);
  await expect(second.locator(".e2ee-note.on")).toBeVisible();
  await second.waitForTimeout(500);
  await expect(second.getByText("Not sent")).toHaveCount(0);
  go();
  await expect(bubble(b, "Leaving now")).toBeVisible();
  await expect(second.locator(".bubble", { hasText: "Leaving now" })).toHaveCount(1);
});

test("a shared post and its note arrive once when the answers got lost", async ({ visit }) => {
  const { ada, bob, chat, a } = await encryptedChat(visit);
  const post = await ada.words("Rye bread, day three");
  await a.goto(`/p/${post.id}`);
  await a.getByRole("button", { name: "Share", exact: true }).first().click();
  const sheet = a.getByRole("dialog", { name: "Share" });
  await sheet.locator(".share-person", { hasText: "Bob" }).click();
  await sheet.getByPlaceholder("Add a message…").fill("Look at this crust");
  const heard = await loseAnswers(a, `**/api/conversations/${chat.id}/messages`);
  await sheet.getByRole("button", { name: "Send", exact: true }).click();
  await expect(sheet.getByRole("alert")).toContainText("Can't reach the server");
  heard();
  await sheet.getByRole("button", { name: "Send", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Sent" })).toBeVisible();
  expect((await messagesOf(bob, chat)).map((m) => m.kind)).toEqual(["text", "post"]);
});

test("a reply to a story arrives once when the answer got lost", async ({ visit }) => {
  const { ada, bob, chat, a } = await encryptedChat(visit);
  await ada.follow(bob);
  const form = new FormData();
  form.append("file", new Blob([readFileSync(PHOTO)], { type: "image/jpeg" }), "photo.jpg");
  const media = await bob.call("POST", "/media", form);
  await bob.call("POST", "/stories", { media_id: media.id });
  await a.goto("/");
  await a.getByRole("button", { name: new RegExp(bob.username) }).first().click();
  const heard = await loseAnswers(a, `**/api/conversations/${chat.id}/messages`);
  const box = a.locator(".story-viewer input");
  await box.fill("Where is this?");
  await box.press("Enter");
  await expect(a.getByText("Can't reach the server")).toBeVisible();
  heard();
  await box.press("Enter");
  await expect(a.getByText(`Sent to ${bob.username}`)).toBeVisible();
  expect(await messagesOf(bob, chat)).toHaveLength(1);
});

test("a voice message arrives once when the answer got lost", async ({ visit, browserName }) => {
  test.skip(browserName !== "chromium", "only Chrome can pretend to have a microphone");
  const { bob, chat, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await a.goto(`/messages/${chat.id}`);
  const heard = await loseAnswers(a, `**/api/conversations/${chat.id}/messages`);
  await a.getByRole("button", { name: "Record a voice message" }).click();
  await a.waitForTimeout(1200);
  await a.getByRole("button", { name: "Send voice message" }).click();
  await expect(a.locator(".recorder").getByRole("alert")).toContainText("Can't reach the server");
  heard();
  await a.getByRole("button", { name: "Send voice message" }).click();
  await expect(a.getByRole("button", { name: "Record a voice message" })).toBeVisible();
  expect((await messagesOf(bob, chat)).map((m) => [m.kind, m.encrypted])).toEqual([["voice", true]]);
});
