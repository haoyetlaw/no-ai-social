/** The small things of everyday chatting, in encrypted chats and in readable ones. */
import { encryptedChat, expect, PHOTO, signUp, test } from "./support.js";

const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const row = (page, name) => page.locator(".conv-row", { hasText: name });
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
};
/** Picks something from the "…" menu of a message. */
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
const messagesOf = async (person, chat) => (await person.call("GET", `/conversations/${chat.id}/messages`)).items;
const say = (person, chat, body, more) => person.call("POST", `/conversations/${chat.id}/messages`, { kind: "text", body, ...more });

test("change a message in an encrypted chat, and the server still can't read it", async ({ visit }) => {
  const { bob, chat, a, b } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await send(a, "Dinner at sevn");
  await expect(bubble(b, "Dinner at sevn")).toBeVisible();
  await b.locator(".composer-input").fill("Not sent yet");
  await act(b, "Dinner at sevn", "Reply");
  await b.locator(".composer-input").fill("Fine by me");
  await b.locator(".composer-input").press("Enter");
  await expect(a.locator(".reply-quote-body")).toHaveText("Dinner at sevn");

  await a.locator(".composer-input").fill("Something else");
  await act(a, "Dinner at sevn", "Edit");
  const box = a.getByRole("textbox", { name: "Edit message" });
  await expect(box).toHaveValue("Dinner at sevn");
  await box.fill("Dinner at seven");
  await box.press("Enter");
  // What was being written comes back.
  await expect(a.locator(".composer-input")).toHaveValue("Something else");
  for (const page of [a, b]) {
    await expect(bubble(page, "Dinner at seven")).toContainText("Edited");
    await expect(page.locator(".reply-quote-body")).toHaveText("Dinner at seven");
  }
  const old = (await messagesOf(bob, chat)).at(-1);
  expect([old.encrypted, old.body, !!old.edited_at]).toEqual([true, "", true]);
  for (const page of [a, b]) {
    await page.reload();
    await expect(bubble(page, "Dinner at seven")).toContainText("Edited");
    await expect(page.locator(".e2ee-failed")).toHaveCount(0);
  }
  await expect(row(b, "Dinner at sevn")).toHaveCount(0);

  // The arrow key goes to the latest one, and Esc leaves it as it was.
  await send(a, "Bring bread");
  await expect(bubble(b, "Bring bread")).toBeVisible();
  await a.locator(".composer-input").press("ArrowUp");
  await expect(box).toHaveValue("Bring bread");
  await box.press("Escape");
  await expect(a.locator(".composer-input")).toHaveValue("");
  await expect(bubble(a, "Bring bread")).not.toContainText("Edited");
});

test("an edit the server refuses puts the old words back", async ({ visit, problems }) => {
  const { chat, a } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await send(a, "Gate B12");
  await expect(a.locator(".receipt", { hasText: "Sent" })).toBeVisible();
  await a.route("**/api/messages/*", (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 400, json: { error: "It's too late to change that message" } }) : route.fallback()));
  await act(a, "Gate B12", "Edit");
  await a.locator(".composer-input").fill("Gate C3");
  await a.locator(".composer-input").press("Enter");
  await expect(a.getByRole("alert")).toContainText("too late");
  await expect(bubble(a, "Gate B12")).not.toContainText("Edited");
  expect(problems).toEqual([]);
});

test("change the caption of an encrypted photo, which stays", async ({ visit }) => {
  const { chat, a, b } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await a.locator("input[type=file]").setInputFiles(PHOTO);
  await a.locator(".composer-input").fill("The vew");
  await expect(a.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await a.locator(".composer-input").press("Enter");
  await expect(bubble(b, "The vew").locator("img")).toBeVisible();
  await act(a, "The vew", "Edit");
  await a.locator(".composer-input").fill("The view");
  await a.locator(".composer-input").press("Enter");
  await expect(bubble(b, "The view")).toContainText("Edited");
  await b.reload();
  await expect(bubble(b, "The view").locator("img")).toBeVisible();
});

test("forward words and a photo to another chat, sealed for it", async ({ visit }) => {
  const { ada, chat, a, b } = await encryptedChat(visit);
  const cat = await signUp("cat");
  const other = await ada.call("POST", "/conversations", { usernames: [cat.username] });
  const c = await visit(cat);
  await c.goto(`/messages/${other.id}`);
  await expect(c.locator(".e2ee-note.on")).toBeVisible();
  await b.goto(`/messages/${chat.id}`);
  await send(b, "Ferry leaves at nine");
  await b.locator("input[type=file]").setInputFiles(PHOTO);
  await b.locator(".composer-input").fill("From the pier");
  await expect(b.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await b.locator(".composer-input").press("Enter");
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "From the pier").locator("img")).toBeVisible();
  for (const words of ["Ferry leaves at nine", "From the pier"]) {
    await act(a, words, "Forward");
    const box = a.getByRole("dialog", { name: "Forward to" });
    await box.locator(".share-person", { hasText: "Cat" }).click();
    await box.getByRole("button", { name: "Forward", exact: true }).click();
    await expect(box).toHaveCount(0);
  }
  await expect(bubble(c, "Ferry leaves at nine")).toBeVisible();
  await expect(bubble(c, "From the pier").locator("img")).toBeVisible();
  await expect(c.locator(".msg-forwarded")).toHaveCount(2);
  const items = await messagesOf(cat, other);
  expect(items.map((m) => [m.kind, m.encrypted, m.body, m.forwarded])).toEqual([["image", true, "", false], ["text", true, "", false]]);
});

test("forwarding from an encrypted chat to one that isn't asks first", async ({ visit }) => {
  const { ada, chat, a, b } = await encryptedChat(visit);
  const cat = await signUp("cat"); // never opened the app, so there's no key to seal it for
  const other = await ada.call("POST", "/conversations", { usernames: [cat.username] });
  await b.goto(`/messages/${chat.id}`);
  await send(b, "The code is 4411");
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "The code is 4411")).toBeVisible();
  await act(a, "The code is 4411", "Forward");
  const box = a.getByRole("dialog", { name: "Forward to" });
  await box.locator(".share-person", { hasText: "Cat" }).click();
  const forward = box.getByRole("button", { name: "Forward", exact: true });
  await forward.click();
  const question = a.getByRole("alertdialog", { name: "Send without encryption?" });
  await expect(question).toContainText("isn't yet");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(box.getByRole("alert")).toContainText("Not sent");
  expect(await messagesOf(cat, other)).toEqual([]);
  await forward.click();
  await question.getByRole("button", { name: "Send anyway" }).click();
  await expect(box).toHaveCount(0);
  expect((await messagesOf(cat, other)).map((m) => [m.body, m.encrypted, m.forwarded])).toEqual([["The code is 4411", false, true]]);
});

test("a reply says what it's about, however far back that is", async ({ visit }) => {
  const { bob, chat, a, b } = await encryptedChat(visit);
  await a.goto(`/messages/${chat.id}`);
  await b.goto(`/messages/${chat.id}`);
  await send(a, "Which colour for the door?");
  await expect(bubble(b, "Which colour")).toBeVisible();
  // More than a page of messages in between.
  await b.evaluate(() => 0);
  for (let i = 0; i < 42; i++) {
    await b.locator(".composer-input").fill(`Thinking ${i}`);
    await b.locator(".composer-input").press("Enter");
  }
  await expect(bubble(a, "Thinking 41")).toBeVisible({ timeout: 25_000 });
  await act(b, "Which colour for the door?", "Reply");
  await send(b, "Green");
  await expect(bubble(a, "Green")).toBeVisible();
  await a.reload();
  await expect(bubble(a, "Green")).toBeVisible();
  await expect(a.locator(".bubble", { hasText: "Which colour" })).toHaveCount(0);
  await expect(a.locator(".reply-quote-body")).toHaveText("Which colour for the door?");
  expect((await messagesOf(bob, chat))[0].reply_to.body).toBe("");
});

test("a line shows where the new messages start, and the chat opens there", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await say(bob, chat, "Old news");
  await say(ada, chat, "Read it");
  for (let i = 1; i <= 25; i++) await say(bob, chat, `Update ${i}`);
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  const line = a.locator(".new-line");
  await expect(line).toHaveText("New messages");
  await expect(line).toBeInViewport();
  await expect(bubble(a, "Update 1")).toBeInViewport();
  await expect(bubble(a, "Update 25")).not.toBeInViewport();
  // Answering means it's been read.
  await a.getByRole("button", { name: "Jump to latest" }).click();
  await expect(bubble(a, "Update 25")).toBeInViewport();
  await send(a, "All clear");
  await expect(line).toHaveCount(0);
  await a.reload();
  await expect(bubble(a, "All clear")).toBeInViewport();
  await expect(line).toHaveCount(0);
});

test("delete a chat for yourself; it comes back empty when someone writes", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await say(bob, chat, "The old plan");
  await say(ada, chat, "Agreed");
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  await expect(bubble(a, "The old plan")).toBeVisible();
  const second = await a.context().newPage();
  await second.goto(`/messages/${chat.id}`);
  await expect(bubble(second, "The old plan")).toBeVisible();
  await chatAct(a, bob.username, "Delete chat");
  await a.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(row(a, bob.username)).toHaveCount(0);
  await expect(a).toHaveURL(/\/messages$/);
  await expect(second.locator(".bubble")).toHaveCount(0);
  expect(await messagesOf(ada, chat)).toEqual([]);
  expect((await ada.call("GET", `/messages/searchable?conversation=${chat.id}`)).items).toEqual([]);
  expect(await messagesOf(bob, chat)).toHaveLength(2);

  // Opening it again from a profile works while it isn't in the list.
  await a.goto(`/${bob.username}`);
  await a.getByRole("button", { name: "Message", exact: true }).click();
  await expect(a.locator(".thread-head")).toContainText(bob.username);
  await say(bob, chat, "A new plan");
  await expect(bubble(a, "A new plan")).toBeVisible();
  await expect(row(a, bob.username)).toContainText("A new plan");
  await expect(a.getByText("The old plan")).toHaveCount(0);
});

test("mute a chat for a while, mark it as unread, and see a draft in the list", async ({ visit }) => {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await say(bob, chat, "Call me");
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  const badge = a.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Messages" }).locator(".nav-badge");
  await expect(bubble(a, "Call me")).toBeVisible();
  await expect(badge).toHaveCount(0);
  await a.locator(".composer-input").fill("I'll ring at");
  await chatAct(a, bob.username, "Mark as unread");
  await expect(a).toHaveURL(/\/messages$/);
  await expect(badge).toHaveText("1");
  await expect(row(a, bob.username)).toHaveClass(/unread/);
  await chatAct(a, bob.username, "Mark as read");
  await expect(badge).toHaveCount(0);
  await expect(row(a, bob.username)).toContainText("Draft: I'll ring at");

  await chatAct(a, bob.username, "Mute");
  await a.getByRole("dialog").getByRole("button", { name: "For 1 hour" }).click();
  await expect(a.getByText(/Muted until/)).toBeVisible();
  const now = await ada.call("GET", `/conversations/${chat.id}`);
  expect(now.muted).toBe(true);
  expect(Math.round((new Date(now.muted_until) - Date.now()) / 60_000)).toBe(60);
  await say(bob, chat, "Still there?");
  await expect(row(a, bob.username)).toContainText("Still there?");
  await expect(badge).toHaveCount(0);
  await chatAct(a, bob.username, "Unmute");
  await expect(badge).toHaveText("1");
});

test("@ suggests the people in a group, and an emoji goes where the cursor is", async ({ visit }) => {
  const [ada, bob, cat] = await Promise.all([signUp("ada"), signUp("bob"), signUp("cat")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username, cat.username], title: "Allotment" });
  const a = await visit(ada);
  await a.goto(`/messages/${chat.id}`);
  const box = a.locator(".composer-input");
  await box.pressSequentially("Hey @bo");
  await expect(a.getByRole("option")).toHaveCount(1);
  await box.press("Enter");
  await expect(box).toHaveValue(`Hey @${bob.username} `);
  await box.fill("Well done all");
  await box.evaluate((el) => el.setSelectionRange(9, 9));
  await a.getByRole("button", { name: "Emoji", exact: true }).click();
  await a.locator(".emoji-panel button.epr-emoji").first().click();
  await expect(box).toHaveValue(/^Well done\P{ASCII}+ all$/u);
});
