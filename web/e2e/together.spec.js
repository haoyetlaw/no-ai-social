/** Where chats, calls and notifications meet: what one of them does to the others. */
import { encryptedChat, expect, signUp, test } from "./support.js";

const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const row = (page, name) => page.locator(".conv-row", { hasText: name });
const badge = (page) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Messages" }).locator(".nav-badge");
const act = async (page, text, action) => {
  const msg = page.locator(".msg", { hasText: text }).first();
  await msg.hover();
  await msg.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
};
const chatAct = async (page, name, action) => {
  await row(page, name).hover();
  await row(page, name).getByRole("button", { name: /Options for/ }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
};
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
};
const say = (person, chat, body, more) => person.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body, ...more });
const seen = async (person, chat) => {
  const c = await person.call("GET", `/conversations/${chat.id}`);
  return [c.unread_count, c.marked_unread];
};
async function pair() {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  return { ada, bob, chat: await ada.call("POST", "/conversations", { usernames: [bob.username] }) };
}

test("a call that ends doesn't mark what was written during it as read", async () => {
  const { ada, bob, chat } = await pair();
  const call = await ada.call("POST", `/conversations/${chat.id}/calls`, { kind: "audio", client_id: "ada" });
  await bob.call("POST", `/calls/${call.id}/accept`, { client_id: "bob" });
  await say(bob, chat, "The address is in here");
  await bob.call("POST", `/calls/${call.id}/end`);
  expect(await seen(ada, chat)).toEqual([1, false]);
});

test("a group call that ends leaves the starter's unread messages alone", async () => {
  const [ada, bob, cat] = await Promise.all([signUp("ada"), signUp("bob"), signUp("cat")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username, cat.username], title: "Trip" });
  const join = (p) => p.call("POST", `/conversations/${chat.id}/group-call`, { kind: "audio", client_id: p.username.replace("_", "-") });
  const leave = (p, call) => p.call("POST", `/group-calls/${call.id}/leave`, { client_id: p.username.replace("_", "-") });
  const call = await join(ada);
  await join(bob);
  await leave(ada, call);
  await ada.call("POST", `/conversations/${chat.id}/read`);
  await say(bob, chat, "Ada, bring the tent");
  await ada.call("PUT", `/conversations/${chat.id}/prefs`, { unread: true });
  await leave(bob, call);
  expect(await seen(ada, chat)).toEqual([1, true]);
  // Bob was in it, so it's no news to him. Cat wasn't.
  for (const p of [bob, cat]) await p.call("POST", `/conversations/${chat.id}/read`);
  const next = await join(ada);
  await join(bob);
  await leave(bob, next);
  await leave(ada, next);
  expect(await seen(bob, chat)).toEqual([0, false]);
  expect(await seen(cat, chat)).toEqual([1, false]);
});

test("a call you took part in isn't an unread message, a missed one is", async () => {
  const { ada, bob, chat } = await pair();
  const ring = () => ada.call("POST", `/conversations/${chat.id}/calls`, { kind: "audio", client_id: "ada" });
  let call = await ring();
  await bob.call("POST", `/calls/${call.id}/accept`, { client_id: "bob" });
  await bob.call("POST", `/calls/${call.id}/end`);
  expect(await seen(bob, chat)).toEqual([0, false]);
  call = await ring();
  await bob.call("POST", `/calls/${call.id}/decline`);
  expect(await seen(bob, chat)).toEqual([0, false]);
  call = await ring();
  await ada.call("POST", `/calls/${call.id}/end`);
  expect(await seen(bob, chat)).toEqual([1, false]);
});

test("sending something into a chat from elsewhere doesn't mark it as read", async () => {
  const { ada, bob, chat } = await pair();
  await say(bob, chat, "Are you coming?");
  await say(ada, chat, "Look at this", { forwarded: true });
  expect(await seen(ada, chat)).toEqual([1, false]);
  const post = await ada.words("A quiet morning");
  await ada.call("POST", `/posts/${post.id}/share`, { method: "dm", conversation_ids: [chat.id] });
  expect(await seen(ada, chat)).toEqual([1, false]);
});

test("a deleted chat that's opened again can be pinned", async () => {
  const { ada, bob, chat } = await pair();
  await say(bob, chat, "Hello");
  await ada.call("DELETE", `/conversations/${chat.id}`);
  await ada.call("PUT", `/conversations/${chat.id}/prefs`, { pinned: true });
  expect((await ada.call("GET", "/conversations")).map((c) => c.id)).toEqual([chat.id]);
  await ada.call("DELETE", `/conversations/${chat.id}`);
  expect(await ada.call("GET", "/conversations")).toEqual([]);
});

test("unsending an unread message takes it off the badge", async ({ visit }) => {
  const { ada, bob, chat } = await pair();
  const a = await visit(ada);
  await a.goto("/settings");
  const m = await say(bob, chat, "Wrong chat");
  await expect(badge(a)).toHaveText("1");
  await bob.call("DELETE", `/messages/${m.id}`);
  await expect(badge(a)).toHaveCount(0);
  await bob.call("POST", `/messages/${m.id}/restore`);
  await expect(badge(a)).toHaveText("1");
});

test("pinning a chat that's muted for a while says it's pinned", async ({ visit }) => {
  const { ada, bob, chat } = await pair();
  await say(bob, chat, "Hello");
  await ada.call("PUT", `/conversations/${chat.id}/prefs`, { muted: true, mute_minutes: 60 });
  const a = await visit(ada);
  await a.goto("/messages");
  await chatAct(a, bob.username, "Pin to top");
  await expect(a.locator(".toast")).toHaveText(/Pinned to the top/);
});

test("the sound comes back on screen when a mute runs out", async ({ visit }) => {
  const { ada, bob, chat } = await pair();
  await say(bob, chat, "Hello");
  await ada.call("PUT", `/conversations/${chat.id}/prefs`, { muted: true, mute_minutes: 1 });
  const a = await visit(ada);
  // The server's clock can't be moved, so the page is told of an earlier end, and then of none.
  let over = false;
  await a.route(/\/api\/conversations(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const list = await res.json();
    for (const c of list) Object.assign(c, over ? { muted: false, muted_until: null } : { muted_until: new Date(Date.now() + 4000).toISOString() });
    await route.fulfill({ response: res, json: list });
  });
  await a.goto("/messages");
  await expect(row(a, bob.username).getByLabel("Muted")).toBeVisible();
  await expect(badge(a)).toHaveCount(0);
  over = true;
  await expect(row(a, bob.username).getByLabel("Muted")).toHaveCount(0);
  await expect(badge(a)).toHaveText("1");
});

test("a message unsent while it was still being opened stays gone", async ({ visit }) => {
  const { chat, bob, a, b } = await encryptedChat(visit);
  await b.goto(`/messages/${chat.id}`);
  await send(b, "First of all");
  await expect(b.locator(".receipt", { hasText: "Sent" })).toBeVisible();
  // Ada's page asks for the words being replied to, and the answer takes its time.
  let answer;
  const slow = new Promise((go) => (answer = go));
  await a.route("**/api/messages/quoted", async (route) => {
    await slow;
    await route.continue();
  });
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "First of all")).toBeVisible();
  await a.goto("/settings");
  for (let i = 0; i < 41; i++) await b.locator(".composer-input").fill(`Then ${i}`).then(() => b.locator(".composer-input").press("Enter"));
  await expect(bubble(b, "Then 40")).toBeVisible();
  await expect.poll(async () => (await bob.call("GET", `/conversations/${chat.id}/messages`)).items.length, { timeout: 25_000 }).toBe(40);
  await expect(b.locator(".receipt", { hasText: /Sent$|Seen/ })).toBeVisible({ timeout: 20_000 });
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "Then 40")).toBeVisible();
  await act(b, "First of all", "Reply");
  const asked = a.waitForRequest("**/api/messages/quoted");
  await send(b, "A slip of the tongue");
  await asked;
  await act(b, "A slip of the tongue", "Unsend");
  await expect(bubble(b, "Message unsent")).toBeVisible();
  await a.waitForTimeout(500);
  answer();
  await expect(bubble(a, "Message unsent")).toBeVisible();
  await expect(bubble(a, "A slip of the tongue")).toHaveCount(0);
});

test("a reply follows what it answers: unsent, and brought back", async ({ visit }) => {
  const { ada, bob, chat } = await pair();
  const first = await say(ada, chat, "Meet at the station");
  for (let i = 0; i < 40; i++) await say(ada, chat, `Line ${i}`);
  await say(bob, chat, "Fine", { reply_to: first.id });
  const b = await visit(bob);
  await b.goto(`/messages/${chat.id}`);
  const quote = b.locator(".reply-quote-body");
  await expect(quote).toHaveText("Meet at the station");
  await ada.call("DELETE", `/messages/${first.id}`);
  await expect(quote).toHaveText("Message unsent");
  await ada.call("POST", `/messages/${first.id}/restore`);
  await expect(quote).toHaveText("Meet at the station");
});

test("a reply shows new words that were written while the chat was closed", async ({ visit }) => {
  const { chat, a, b } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await send(a, "Table for tow");
  await expect(bubble(b, "Table for tow")).toBeVisible();
  await act(b, "Table for tow", "Reply");
  await send(b, "Lovely");
  await expect(bubble(a, "Lovely")).toBeVisible();
  // Enough to push the first message off the page the chat opens with.
  for (let i = 0; i < 39; i++) await b.locator(".composer-input").fill(`And ${i}`).then(() => b.locator(".composer-input").press("Enter"));
  await expect(bubble(a, "And 38")).toBeVisible({ timeout: 25_000 });
  await b.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Home", exact: true }).click();
  await act(a, "Table for tow", "Edit");
  await a.locator(".composer-input").fill("Table for two");
  await a.locator(".composer-input").press("Enter");
  await expect(bubble(a, "Table for two")).toContainText("Edited");
  await b.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Messages" }).click();
  await row(b, "ada").click();
  await expect(bubble(b, "And 38")).toBeVisible();
  await expect(b.locator(".reply-quote-body")).toHaveText("Table for two");
});

test("an edit that didn't get through can be tried again", async ({ visit }) => {
  const { ada, chat } = await pair();
  await say(ada, chat, "Gate B12");
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  await a.route("**/api/messages/*", (route) => (route.request().method() === "PUT" ? route.abort() : route.fallback()));
  await act(a, "Gate B12", "Edit");
  await a.locator(".composer-input").fill("Gate C3, by the lifts");
  await a.locator(".composer-input").press("Enter");
  await expect(a.locator("p.error[role=alert]")).toBeVisible();
  await expect(a.getByRole("textbox", { name: "Edit message" })).toHaveValue("Gate C3, by the lifts");
  await a.unroute("**/api/messages/*");
  await a.locator(".composer-input").press("Enter");
  await expect(bubble(a, "Gate C3, by the lifts")).toContainText("Edited");
});
