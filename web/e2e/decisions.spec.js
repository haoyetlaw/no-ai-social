import { PASSWORD, admin, call, expect, signUp, test } from "./support.js";

/** A moderator, and a post by someone new that a third person reported. */
async function reportedPost(words) {
  const [mod, ada, bob, boss] = [await signUp("mod"), await signUp("ada"), await signUp("bob"), await admin()];
  const { id } = await mod.call("GET", "/me");
  await boss.call("PATCH", `/admin/users/${id}`, { role: "moderator" });
  const post = await ada.words(`${words} ${ada.username}`);
  await bob.call("POST", "/reports", { target_type: "post", target_id: post.id, reason: "harassment" });
  return { mod, ada, bob, boss, post };
}

test("someone reads why they were suspended, appeals, and gets everything back", async ({ visit }) => {
  const { mod, ada, post } = await reportedPost("Go home");
  const a = await visit(ada);
  await a.goto("/");
  const m = await visit(mod);
  await m.goto("/admin");
  await expect(m.getByRole("heading", { name: "Moderation" })).toBeVisible();
  await expect(m.getByRole("tab")).toHaveText([/Reports/, /Appeals/, /AI disputes/, /Content/]);
  await m.locator(".report", { hasText: ada.username }).getByRole("button", { name: "Warn or suspend" }).click();
  const dialog = m.getByRole("dialog");
  await expect(dialog.getByText("Ban", { exact: true })).toHaveCount(0);
  await dialog.getByLabel("Suspend").check();
  await dialog.getByRole("button", { name: "7 days" }).click();
  await dialog.getByLabel("Message to them").fill("We talked about this");
  await dialog.getByRole("button", { name: "Suspend for 7 days" }).click();
  await expect(m.locator(".report", { hasText: ada.username })).toHaveCount(0);

  // The app that was open says so at once.
  await expect(a.getByText("Your account is suspended until")).toBeVisible();
  await a.getByRole("link", { name: "See why" }).click();
  const decision = a.locator(".decision");
  await expect(decision).toContainText("because of bullying or harassment");
  await expect(decision).toContainText("We talked about this");
  await expect(decision).toContainText("Go home");
  await decision.getByRole("button", { name: "Appeal this" }).click();
  await decision.getByLabel("Why was this a mistake?").fill("It was a line from a film we both like");
  await decision.getByRole("button", { name: "Send appeal" }).click();
  await expect(decision).toContainText("A person on our team will read it");

  await m.getByRole("tab", { name: /Appeals/ }).click();
  const appeal = m.locator(".report", { hasText: ada.username });
  await expect(appeal).toContainText("a line from a film");
  await appeal.getByLabel("Answer they'll read").fill("Fair enough, sorry");
  await appeal.getByRole("button", { name: "Take it back" }).click();
  await expect(decision).toContainText("Fair enough, sorry");
  await expect(a.getByText("Your account is suspended until")).toHaveCount(0);
  await a.goto(`/p/${post.id}`);
  await expect(a.getByText("Go home").first()).toBeVisible();
});

test("a banned person logs in to read why, and can appeal", async ({ visit }) => {
  const { ada, boss } = await reportedPost("Click my link");
  const m = await visit(boss);
  await m.goto("/admin?tab=reports");
  await m.locator(".report", { hasText: ada.username }).getByRole("button", { name: "Warn, suspend or ban" }).click();
  await m.getByRole("dialog").getByLabel("Ban").check();
  await m.getByRole("dialog").getByLabel("Reason").selectOption("scam");
  await m.getByRole("dialog").getByRole("button", { name: "Ban", exact: true }).click();
  await expect(m.locator(".report", { hasText: ada.username })).toHaveCount(0);

  const a = await visit();
  await a.goto("/login");
  await a.getByLabel("Username or email").fill(ada.username);
  await a.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await a.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(a.locator(".decision")).toContainText("Your account was banned because of a scam or fraud");
  await a.getByRole("button", { name: "Appeal this" }).click();
  await a.getByLabel("Why was this a mistake?").fill("Someone else used my account");
  await a.getByRole("button", { name: "Send appeal" }).click();
  await expect(a.locator(".decision")).toContainText("Someone else used my account");
  await expect(a.getByRole("button", { name: "Send appeal" })).toHaveCount(0);
  const [waiting] = (await call("GET", "/admin/appeals", undefined, boss.token)).filter((x) => x.username === ada.username);
  expect(waiting.kind).toBe("ban");
});

test("a report can show what was said before an encrypted message", async ({ visit }) => {
  const [ada, bob, boss] = [await signUp("ada"), await signUp("bob"), await admin()];
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  const [a, b] = [await visit(ada), await visit(bob)];
  for (const page of [a, b]) await page.goto(`/messages/${chat.id}`);
  for (const page of [a, b]) await expect(page.locator(".e2ee-note.on")).toBeVisible();
  for (const words of ["Lend me money", "I said lend me money", "Or else"]) {
    await a.locator(".composer-input").fill(words);
    await a.locator(".composer-input").press("Enter");
    await expect(b.locator(".bubble", { hasText: words }).last()).toBeVisible();
  }
  const last = b.locator(".msg", { hasText: "Or else" });
  await last.hover();
  await last.getByRole("button", { name: "More options" }).click();
  await b.getByRole("menuitem", { name: "Report" }).click();
  await b.getByLabel("Bullying or harassment").check();
  await b.getByLabel("Also include the 2 messages before it").check();
  await b.getByRole("button", { name: "Submit report" }).click();
  await expect(b.getByText("Thanks for letting us know")).toBeVisible();

  const m = await visit(boss);
  await m.goto("/admin?tab=reports");
  const card = m.locator(".report", { hasText: "Or else" }).filter({ hasText: ada.username });
  await card.getByText("The 2 messages before it").click();
  await expect(card.locator(".report-before li")).toHaveText([/Lend me money/, /I said lend me money/]);
});
