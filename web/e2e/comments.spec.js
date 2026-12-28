import { CLIP, PHOTO, expect, signUp, test } from "./support.js";
import { readFileSync } from "node:fs";

const options = async (page, comment, name) => {
  await comment.getByRole("button", { name: "Comment options" }).first().click();
  await page.getByRole("menuitem", { name, exact: true }).click();
};
const commentOn = (person, post, body, more) => person.call("POST", `/posts/${post.id}/comments`, { body, ...more });
const words = (page, text) => page.locator(".comment:not(.reply)", { hasText: text });

test("answer a reply, and the notification leads right to it", async ({ visit }) => {
  const [ann, ben, cat] = await Promise.all([signUp("ann"), signUp("ben"), signUp("cat")]);
  const post = await ann.words("Which trail?");
  const top = await commentOn(ben, post, "The one by the river");
  await commentOn(ben, post, "Bring boots", { parent_id: top.id });
  for (let i = 0; i < 3; i++) await commentOn(cat, post, `Something else ${i}`);
  const c = await visit(cat);
  await c.goto(`/p/${post.id}`);
  await c.getByRole("button", { name: /View replies \(1\)/ }).click();
  await c.locator(".comment.reply", { hasText: "Bring boots" }).getByRole("button", { name: "Reply", exact: true }).click();
  const box = c.getByLabel(`Reply to ${ben.username}`);
  await expect(box).toBeFocused();
  await box.fill("Is it muddy?");
  await box.press("Enter");
  await expect(c.locator(".comment.reply", { hasText: "Is it muddy?" }).getByRole("link", { name: `@${ben.username}` })).toBeVisible();
  await expect(c.getByText("Hide replies")).toBeVisible();

  const b = await visit(ben);
  await b.goto("/activity");
  await b.locator(".notif-text a", { hasText: "Is it muddy?" }).click();
  await expect(b).toHaveURL(/\?c=/);
  await expect(b.locator(".comment.reply.linked", { hasText: "Is it muddy?" })).toBeInViewport();
  await expect(b.locator(".comment.reply")).toHaveCount(2);
});

test("edit a comment, on more than one line", async ({ visit }) => {
  const [ann, ben] = await Promise.all([signUp("ann"), signUp("ben")]);
  const post = await ann.words("Say something");
  const page = await visit(ben);
  await page.goto(`/p/${post.id}`);
  const box = page.getByLabel("Add a comment");
  await box.fill("First lien");
  await box.press("Shift+Enter");
  await box.pressSequentially("Second line");
  await box.press("Enter");
  const mine = page.locator(".comment");
  await expect(mine.locator(".comment-text")).toHaveText("First lien\nSecond line", { useInnerText: true });
  await options(page, mine, "Edit");
  await page.getByLabel("Edit comment").fill("First line\nSecond line");
  await page.getByLabel("Edit comment").press("Enter");
  await expect(mine).toContainText("First line");
  await expect(mine).toContainText("Edited");
});

test("typing @ suggests people, and picks one with the keyboard", async ({ visit }) => {
  const [ann, ben] = await Promise.all([signUp("ann"), signUp("benedict")]);
  const post = await ann.words("Who was there?");
  const page = await visit(ann);
  await page.goto(`/p/${post.id}`);
  const box = page.getByLabel("Add a comment");
  await box.pressSequentially(`It was @${ben.username.slice(0, 14)}`);
  const pick = page.getByRole("option", { name: ben.username });
  await expect(pick).toBeVisible();
  await expect(pick).toHaveAttribute("aria-selected", "true");
  await box.press("Enter");
  await expect(box).toHaveValue(`It was @${ben.username} `);
  await expect(page.getByRole("listbox")).toHaveCount(0);
  // Escape only closes the list.
  await box.pressSequentially("and @benedict");
  await expect(page.getByRole("listbox")).toBeVisible();
  await box.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await box.fill(`It was @${ben.username}`);
  await box.press("Enter");
  await expect(page.locator(".comment").getByRole("link", { name: `@${ben.username}` })).toBeVisible();
});

test("pin, hide and undo, and change the order", async ({ visit }) => {
  const [ann, ben, eve] = await Promise.all([signUp("ann"), signUp("ben"), signUp("eve")]);
  const post = await ann.words("Thoughts?");
  await commentOn(ben, post, "Lovely light");
  await commentOn(eve, post, "Rubbish");
  await commentOn(ben, post, "Where is this?");
  const a = await visit(ann);
  await a.goto(`/p/${post.id}`);
  await options(a, words(a, "Where is this?"), "Pin");
  await expect(a.locator(".comment").first()).toContainText("Where is this?");
  await a.reload();
  await expect(a.locator(".comment").first()).toContainText(`Pinned by ${ann.username}`);
  await expect(a.locator(".comment").first()).toContainText("Where is this?");
  await a.getByRole("button", { name: "Newest" }).click();
  await expect(a.locator(".comment-text")).toHaveText(["Where is this?", "Rubbish", "Lovely light"]);

  await options(a, words(a, "Rubbish"), "Hide");
  await expect(words(a, "Rubbish")).toHaveCount(0);
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(words(a, "Rubbish")).toBeVisible();
  await options(a, words(a, "Rubbish"), "Hide");
  await expect(words(a, "Rubbish")).toHaveCount(0);

  const [b, e] = [await visit(ben), await visit(eve)];
  await b.goto(`/p/${post.id}`);
  await expect(words(b, "Lovely light")).toBeVisible();
  await expect(words(b, "Rubbish")).toHaveCount(0);
  await e.goto(`/p/${post.id}`);
  await expect(words(e, "Rubbish")).toBeVisible();
});

test("all comments on your posts in one place, with hidden words", async ({ visit }) => {
  const [ann, ben, eve] = await Promise.all([signUp("ann"), signUp("ben"), signUp("eve")]);
  const [one, two] = [await ann.words("First post"), await ann.words("Second post")];
  const a = await visit(ann);
  await a.goto("/settings?s=privacy&focus=words");
  await a.getByRole("textbox", { name: "Hidden words" }).fill("cheap pills, Loser");
  await a.getByRole("button", { name: "Add", exact: true }).click();
  await expect(a.locator(".word-chip")).toHaveText(["cheap pills", "loser"]);
  await commentOn(ben, one, "How long did it take?");
  await commentOn(eve, two, "What a LOSER");
  await commentOn(eve, two, "Come on then");

  await a.goto(`/${ann.username}`);
  await a.locator(".profile-actions").getByRole("link", { name: "Comments" }).click();
  await expect(a.locator(".inbox-row")).toHaveCount(2);
  await a.getByRole("button", { name: "Not answered" }).click();
  const ask = a.locator(".inbox-row", { hasText: "How long did it take?" });
  await ask.getByRole("button", { name: "Reply", exact: true }).click();
  await ask.getByLabel(`Reply to ${ben.username}`).fill("Two weeks");
  await ask.getByRole("button", { name: "Post", exact: true }).click();
  await expect(ask).toHaveCount(0);

  await a.getByRole("button", { name: "Hidden", exact: true }).click();
  const bad = a.locator(".inbox-row", { hasText: "What a LOSER" });
  await expect(bad).toContainText("Has a hidden word");
  await bad.getByRole("button", { name: "Show to everyone" }).click();
  await expect(bad).toHaveCount(0);

  await a.getByRole("button", { name: "All", exact: true }).click();
  await expect(a.locator(".inbox-row")).toHaveCount(3);
  await options(a, a.locator(".inbox-row", { hasText: "Come on then" }), "Delete and block");
  await a.getByRole("alertdialog").getByRole("button", { name: "Block", exact: true }).click();
  await expect(a.locator(".inbox-row")).toHaveCount(1);
  const e = await visit(eve);
  await e.goto(`/p/${two.id}`);
  await expect(e.getByText("This post isn't here")).toBeVisible();
});

test("a link to a comment on a short opens its comments", async ({ visit }) => {
  const ann = await signUp("ann");
  const form = new FormData();
  form.append("file", new Blob([readFileSync(CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await ann.call("POST", "/media", form);
  await expect.poll(async () => (media = await ann.call("GET", `/media/${media.id}`)).status, { timeout: 40_000 }).toBe("ready");
  const post = await ann.call("POST", "/posts", { kind: "reel", caption: "Round and round", media_ids: [media.id] });
  const c = await commentOn(ann, post, "Listen to this bit");
  const page = await visit();
  await page.goto(`/p/${post.id}?c=${c.id}`);
  await expect(page.getByRole("dialog", { name: "Comments" }).locator(".comment.linked")).toContainText("Listen to this bit");
});

test("a pinned comment that was hidden comes back without its pin", async ({ visit }) => {
  const [ann, ben] = await Promise.all([signUp("ann"), signUp("ben")]);
  const post = await ann.words("Thoughts?");
  const c = await commentOn(ben, post, "Lovely light");
  await ann.call("POST", `/comments/${c.id}/pin`);
  const a = await visit(ann);
  await a.goto(`/p/${post.id}`);
  await expect(words(a, "Lovely light")).toContainText("Pinned by");
  await options(a, words(a, "Lovely light"), "Hide");
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(words(a, "Lovely light")).toBeVisible();
  await expect(words(a, "Lovely light")).not.toContainText("Pinned by");
});

test("in one place, a comment takes its replies along, and one answer is enough", async ({ visit }) => {
  const [ann, ben, cat] = await Promise.all([signUp("ann"), signUp("ben"), signUp("cat")]);
  const post = await ann.words("Which trail?");
  const river = await commentOn(ben, post, "The one by the river");
  await commentOn(cat, post, "Too muddy", { parent_id: river.id });
  const hill = await commentOn(ben, post, "Or up the hill");
  await commentOn(cat, post, "How steep?", { parent_id: hill.id });
  const a = await visit(ann);
  await a.goto("/me/comments");
  const rows = a.locator(".inbox-row .comment-text");
  const all = ["How steep?", "Or up the hill", "Too muddy", "The one by the river"];
  await expect(rows).toHaveText(all);
  await options(a, a.locator(".inbox-row", { hasText: "The one by the river" }), "Delete");
  await expect(rows).toHaveText(all.slice(0, 2));
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(rows).toHaveText(all);

  // Both lists look the same here, so wait for the second one to arrive.
  const waiting = a.waitForResponse(/filter=waiting/);
  await a.getByRole("button", { name: "Not answered" }).click();
  await waiting;
  await expect(rows).toHaveText(all);
  const steep = a.locator(".inbox-row", { hasText: "How steep?" });
  await steep.getByRole("button", { name: "Reply", exact: true }).click();
  await steep.getByLabel(`Reply to ${cat.username}`).fill("Very");
  await steep.getByRole("button", { name: "Post", exact: true }).click();
  await expect(rows).toHaveText(all.slice(2));
  await a.reload();
  await expect(rows).toHaveText(all.slice(2));
});

test("a voice comment leaves the words and the photo in the box", async ({ visit, browserName }) => {
  test.skip(browserName !== "chromium", "only Chrome can pretend to have a microphone");
  const ann = await signUp("ann");
  const post = await ann.words("Say something");
  const page = await visit(ann);
  await page.goto(`/p/${post.id}`);
  const box = page.getByLabel("Add a comment");
  await box.fill("Half a thought");
  await page.locator('.composer input[type="file"]').setInputFiles(PHOTO);
  await expect(page.locator(".attach-preview")).toBeVisible();
  await page.getByRole("button", { name: "Record a voice message" }).click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: "Send voice message" }).click();
  await expect(page.locator(".comment audio")).toHaveCount(1);
  await expect(box).toHaveValue("Half a thought");
  await expect(page.locator(".attach-preview")).toBeVisible();
});

test("words written while a comment is on its way stay in the box", async ({ visit }) => {
  const ann = await signUp("ann");
  const post = await ann.words("Say something");
  const page = await visit(ann);
  let send;
  const sent = new Promise((go) => (send = go));
  await page.route(`**/api/posts/${post.id}/comments`, async (route) => {
    if (route.request().method() === "POST") await sent;
    return route.continue();
  });
  await page.goto(`/p/${post.id}`);
  const box = page.getByLabel("Add a comment");
  await box.fill("First");
  await box.press("Enter");
  await box.pressSequentially(" and one more");
  send();
  await expect(page.locator(".comment .comment-text")).toHaveText("First");
  await expect(box).toHaveValue("and one more");
  await box.press("Enter");
  await expect(page.locator(".comment")).toHaveCount(2);
  await expect(box).toHaveValue("");
});

test("a voice comment that didn't go out can be sent again", async ({ visit, browserName }) => {
  test.skip(browserName !== "chromium", "only Chrome can pretend to have a microphone");
  const ann = await signUp("ann");
  const post = await ann.words("Say something");
  const page = await visit(ann);
  let cut = true;
  await page.route(`**/api/posts/${post.id}/comments`, (route) => (cut && route.request().method() === "POST" ? route.fulfill({ status: 409, body: "{}" }) : route.continue()));
  await page.goto(`/p/${post.id}`);
  await page.getByRole("button", { name: "Record a voice message" }).click();
  await page.waitForTimeout(1200);
  const send = page.getByRole("button", { name: "Send voice message" });
  await send.click();
  await expect(page.locator(".composer").getByRole("alert")).toHaveCount(1);
  cut = false;
  await send.click();
  await expect(page.locator(".comment audio")).toHaveCount(1);
  await expect(send).toHaveCount(0);
});

test("deleting a comment stops answering it, and blocking takes all of theirs off the count", async ({ visit }) => {
  const [ann, ben, cat] = await Promise.all([signUp("ann"), signUp("ben"), signUp("cat")]);
  const post = await ann.words("Thoughts?");
  const stays = await commentOn(cat, post, "Lovely light");
  await commentOn(ben, post, "Rubbish", { parent_id: stays.id });
  await commentOn(ben, post, "Really bad");
  await commentOn(cat, post, "Oh dear");
  const page = await visit(ann);
  await page.goto(`/p/${post.id}`);
  await words(page, "Oh dear").getByRole("button", { name: "Reply", exact: true }).click();
  await expect(page.getByText(`Replying to @${cat.username}`)).toBeVisible();
  await options(page, words(page, "Oh dear"), "Delete");
  await expect(page.getByText("Replying to")).toHaveCount(0);

  await page.getByRole("button", { name: "View replies (1)" }).click();
  await expect(page.locator(".comment.reply")).toContainText("Rubbish");
  await options(page, words(page, "Really bad"), "Delete and block");
  await page.getByRole("alertdialog").getByRole("button", { name: "Block", exact: true }).click();
  await expect(page.locator(".comment")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /^Comment.*\b1$/ }).first()).toBeVisible();
});

test("a long comment in Chinese is cut short like others", async ({ visit }) => {
  const ann = await signUp("ann");
  const post = await ann.words("Thoughts?");
  await commentOn(ann, post, "山高水长".repeat(80));
  const page = await visit(ann);
  await page.goto(`/p/${post.id}`);
  await expect(page.locator(".comment-text")).toHaveClass(/cut/);
  await page.locator(".comment").getByRole("button", { name: "…more" }).click();
  await expect(page.locator(".comment-text")).not.toHaveClass(/cut/);
});
