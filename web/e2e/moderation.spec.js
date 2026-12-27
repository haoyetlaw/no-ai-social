import { PHOTO, admin, call, expect, signUp, test } from "./support.js";

const bubble = (page, text) => page.locator(".bubble", { hasText: text }).first();
const send = async (page, text) => {
  await page.locator(".composer-input").fill(text);
  await page.locator(".composer-input").press("Enter");
  await expect(bubble(page, text)).toBeVisible();
};
const options = async (page, within, name) => {
  await within.hover();
  await within.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name }).click();
};

/** Two people in an encrypted chat, each in their own browser. */
async function encryptedChat(visit) {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const [a, b] = [await visit(ada), await visit(bob)];
  for (const page of [a, b]) await page.goto(`/messages/${chat.id}`);
  for (const page of [a, b]) await expect(page.locator(".e2ee-note.on")).toBeVisible();
  return { ada, bob, a, b, chat };
}

const report = async (page) => {
  await page.getByLabel("Bullying or harassment").check();
  await page.getByRole("button", { name: "Submit report" }).click();
  await expect(page.getByText("Thanks for letting us know")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).last().click();
};

test("a reported encrypted message is proven genuine, even after it's unsent", async ({ visit }) => {
  const { ada, a, b } = await encryptedChat(visit);
  await send(a, "Nobody likes you");
  await a.locator(".thread-composer input[type=file]").setInputFiles(PHOTO);
  await a.locator(".send-round:not([disabled])").click();
  await expect(b.locator('.bubble img.msg-img[src^="blob:"]')).toBeVisible();

  await options(b, b.locator(".msg", { hasText: "Nobody likes you" }), "Report");
  await report(b);
  await options(b, b.locator(".msg", { has: b.locator(".media-open") }), "Report");
  await report(b);
  // Taking it back doesn't take the proof away.
  await options(a, a.locator(".msg", { hasText: "Nobody likes you" }), "Unsend");
  await expect(b.getByText("Message unsent")).toBeVisible();

  const m = await visit(await admin());
  await m.goto("/admin?tab=reports");
  const words = m.locator(".report", { hasText: "Nobody likes you" }).filter({ hasText: ada.username });
  await expect(words).toContainText("Verified");
  await expect(words).toContainText("Not visible any more");
  const photo = m.locator(".report", { hasText: ada.username }).filter({ has: m.locator('img.msg-img[src^="blob:"]') });
  await expect(photo).toContainText("Verified");
  // A moderator's decision reaches the chat that's open.
  await photo.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(b.locator(".bubble img.msg-img")).toHaveCount(0);
});

test("unsending a message can be undone", async ({ visit }) => {
  const { a, b } = await encryptedChat(visit);
  await send(a, "See you at six");
  await expect(bubble(b, "See you at six")).toBeVisible();
  await options(a, a.locator(".msg", { hasText: "See you at six" }), "Unsend");
  await expect(bubble(b, "Message unsent")).toBeVisible();
  await a.getByRole("button", { name: "Undo" }).click();
  await expect(bubble(a, "See you at six")).toBeVisible();
  await expect(bubble(b, "See you at six")).toBeVisible();
  await b.reload();
  await expect(bubble(b, "See you at six")).toBeVisible();
});

test("dismiss several reports at once, and undo it", async ({ visit }) => {
  const [ada, bob, cat, mod] = [await signUp("ada"), await signUp("bob"), await signUp("cat"), await admin()];
  const posts = [await ada.words(`Cheap watches ${ada.username}`), await ada.words(`Cheaper watches ${ada.username}`)];
  for (const p of posts) for (const who of [bob, cat]) await who.call("POST", "/reports", { target_type: "post", target_id: p.id, reason: "spam" });
  const page = await visit(mod);
  await page.goto("/admin?tab=reports");
  const mine = page.locator(".report", { hasText: ada.username });
  await expect(mine).toHaveCount(2);
  await expect(mine.first()).toContainText("2 people");
  for (const card of [mine.nth(0), mine.nth(1)]) await card.getByRole("checkbox").check();
  const bar = page.getByRole("region", { name: "Actions for everything selected" });
  await expect(bar).toContainText("2 reports");
  await bar.getByRole("button", { name: "Dismiss" }).click();
  await expect(mine).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(mine).toHaveCount(2);
});

test("ban several accounts at once, and undo it", async ({ visit }) => {
  const [ada, bob, mod] = [await signUp("ringone"), await signUp("ringtwo"), await admin()];
  const page = await visit(mod);
  const listed = async (who) => (await call("GET", `/admin/users?q=${who.username}`, undefined, mod.token))[0].status;
  await page.goto("/admin?tab=users");
  await page.getByLabel("Search users").fill("ring");
  for (const p of [ada, bob]) await page.getByLabel(`Select @${p.username}`).check();
  await page.getByRole("region", { name: "Actions for everything selected" }).getByRole("button", { name: "Ban" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Banned: 2")).toBeVisible();
  expect([await listed(ada), await listed(bob)]).toEqual(["banned", "banned"]);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => [await listed(ada), await listed(bob)]).toEqual(["active", "active"]);
});
