import { card, expect, PASSWORD, signUp, test, unique } from "./support.js";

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
