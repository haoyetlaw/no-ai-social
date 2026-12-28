import { admin, call, card, expect, PASSWORD, signUp, test, unique } from "./support.js";

test("a friend joins with an invite link, and both follow each other", async ({ visit }) => {
  const mira = await signUp("mira");
  const words = `Hello friends ${unique("i")}`;
  await mira.words(words);
  const hers = await visit(mira);
  await hers.goto("/");
  await hers.locator(".invite-card").getByRole("button", { name: "Invite friends" }).click();
  const link = hers.getByRole("dialog").getByLabel("Your invite link");
  await expect(link).toHaveValue(/\/invite\/\w{10}$/);

  const page = await visit();
  await page.goto(new URL(await link.inputValue()).pathname);
  await expect(page.getByRole("heading", { name: /invited you to Human/ })).toBeVisible();
  await page.getByRole("button", { name: "Create an account" }).click();
  const name = unique("noor");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@test.com`);
  await page.getByLabel("Username", { exact: true }).fill(name);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();
  await expect(page.getByText("now follow each other")).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByRole("button", { name: "Go to your feed" }).click();
  await expect(card(page, words)).toBeVisible();
  expect((await mira.call("GET", `/users/${name}`)).follow_status).toBe("accepted");
});

test("an invite that no longer works says so", async ({ visit }) => {
  const page = await visit();
  await page.goto("/invite/nothinghere");
  await expect(page.getByRole("heading", { name: "This invite has ended" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Join anyway" })).toBeVisible();
});

test("joining with a private account's link asks them first", async ({ visit }) => {
  const mira = await signUp("mira", { birth_date: `${new Date().getFullYear() - 16}-01-01`, country: "MY", guardian_ok: true });
  const words = `For friends ${unique("i")}`;
  await mira.words(words);
  const hers = await visit(mira);
  await hers.goto("/");
  await hers.locator(".invite-card").getByRole("button", { name: "Invite friends" }).click();
  await expect(hers.getByRole("dialog").getByText("they'll ask to follow you")).toBeVisible();
  const { code } = await mira.call("GET", "/me/invite");

  const page = await visit();
  await page.goto(`/invite/${code}`);
  await expect(page.getByText("we'll ask Mira if you can follow them")).toBeVisible();
  await page.getByRole("button", { name: "Create an account" }).click();
  const name = unique("noor");
  await page.getByLabel("Email", { exact: true }).fill(`${name}@test.com`);
  await page.getByLabel("Username", { exact: true }).fill(name);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Birthday").fill("1995-04-12");
  await page.getByLabel("Country").selectOption("MY");
  await page.getByRole("button", { name: "Sign up" }).click();
  await expect(page.getByText("You asked to follow Mira")).toBeVisible();
  await page.goto(`/${mira.username}`);
  await expect(page.getByText("This account is private")).toBeVisible();
  await expect(card(page, words)).toHaveCount(0);

  await hers.goto("/activity");
  await hers.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(async () => (await mira.call("GET", `/users/${name}`)).follows_you).toBe(true);
  expect((await mira.call("GET", `/users/${name}`)).follow_status).toBe("none");
});

test("a link leaves an open follow request to a private sender, and rests while they're suspended", async ({ visit }) => {
  const [mira, noor] = [await signUp("mira"), await signUp("noor")];
  await mira.call("PATCH", "/me", { is_private: true });
  await noor.follow(mira);
  const { code } = await mira.call("GET", "/me/invite");
  const page = await visit(noor);
  await page.goto(`/invite/${code}`);
  await page.getByRole("button", { name: /Follow/ }).click();
  await expect(page).toHaveURL(new RegExp(`/${mira.username}$`));
  expect((await noor.call("GET", `/users/${mira.username}`)).follow_status).toBe("pending");
  const kinds = (await mira.call("GET", "/notifications")).items.map((n) => n.kind);
  expect(kinds.filter((k) => k === "follow_request")).toHaveLength(1);

  const { id } = await mira.call("GET", "/me");
  await (await admin()).call("POST", `/admin/users/${id}/decide`, { action: "suspend", days: 3, reason: "spam" });
  await page.goto(`/invite/${code}`);
  await expect(page.getByRole("heading", { name: "This invite has ended" })).toBeVisible();
});

test("someone the sender blocked can't use their link", async ({ visit }) => {
  const [mira, noor] = [await signUp("mira"), await signUp("noor")];
  const { code } = await mira.call("GET", "/me/invite");
  await mira.call("POST", `/users/${noor.username}/block`);
  const page = await visit(noor);
  await page.goto(`/invite/${code}`);
  await expect(page.getByRole("heading", { name: "This invite has ended" })).toBeVisible();
  expect((await call("GET", `/invites/${code}`)).from.username).toBe(mira.username);
});
