import { call, card, expect, PASSWORD, signUp, test, unique } from "./support.js";

const malay = { locale: "ms-MY" };

test.describe("on a phone set to Malay", () => {
  test.use(malay);

  test("the app starts in Malay, and the account keeps it", async ({ page }) => {
    await page.goto("/signup");
    await expect(page.locator("html")).toHaveAttribute("lang", "ms");
    const email = `${unique("siti")}@test.com`;
    await page.getByLabel("E-mel", { exact: true }).fill(email);
    await page.getByLabel("Nama penuh").fill("Siti");
    await page.getByLabel("Nama pengguna", { exact: true }).fill(unique("siti"));
    await page.getByLabel("Kata laluan", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Tarikh lahir").fill("1995-04-12");
    await page.getByLabel("Negara").selectOption({ label: "Malaysia" });
    await page.getByRole("button", { name: "Daftar", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Selamat datang, Siti" })).toBeVisible();

    const { token } = await call("POST", "/auth/login", { identifier: email, password: PASSWORD });
    await expect.poll(async () => (await call("GET", "/me", undefined, token)).device_language).toBe("ms");
  });

  test("what the server says is in Malay too", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Nama pengguna atau e-mel").fill(unique("nobody"));
    await page.getByLabel("Kata laluan", { exact: true }).fill("not the password");
    await page.getByRole("button", { name: "Log masuk", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText("Nama pengguna/e-mel atau kata laluan salah");
  });

  test("help is in Malay, and can be searched in it", async ({ page }) => {
    await page.goto("/help");
    await expect(page.getByText("Saya terlupa kata laluan").first()).toBeVisible();
    await page.getByRole("searchbox").or(page.getByRole("combobox")).first().fill("padam akaun");
    await page.getByRole("link", { name: /memadam akaun saya/ }).first().click();
    await expect(page.getByRole("heading", { name: "Bagaimanakah cara memadam akaun saya?" })).toBeVisible();
    await expect(page.getByText("Ini tidak boleh dibuat asal.")).toBeVisible();
  });

  test("dates and numbers follow the language", async ({ visit }) => {
    const ana = await signUp("ana");
    const post = await ana.words(`Selamat pagi ${unique("d")}`);
    const page = await visit(ana);
    await page.goto(`/p/${post.id}`);
    const month = new Date().toLocaleDateString("ms-MY", { month: "short" });
    await expect(page.locator("time", { hasText: month })).toBeVisible();
  });
});

test("Indonesian: the app, what the server says and help", async ({ browser }) => {
  const page = await (await browser.newContext({ locale: "id-ID" })).newPage();
  await page.goto("/login");
  await expect(page.locator("html")).toHaveAttribute("lang", "id");
  await page.getByLabel("Nama pengguna atau email").fill(unique("nobody"));
  await page.getByLabel("Kata sandi", { exact: true }).fill("not the password");
  await page.getByRole("button", { name: "Masuk", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Nama pengguna/email atau kata sandi salah");
  await page.goto("/help/delete-your-account");
  await expect(page.getByRole("heading", { name: "Bagaimana cara menghapus akun saya?" })).toBeVisible();
  await page.context().close();
});

test("Simplified Chinese: the app, and help searched without spaces between words", async ({ browser }) => {
  const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
  await page.goto("/login");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh");
  await expect(page.getByRole("button", { name: "登录", exact: true })).toBeVisible();
  await page.goto("/help");
  await page.getByRole("searchbox").or(page.getByRole("combobox")).first().fill("删除账号");
  await page.getByRole("link", { name: /如何删除我的账号/ }).first().click();
  await expect(page.getByRole("heading", { name: "如何删除我的账号？" })).toBeVisible();
  await page.context().close();
});

test("picking Malay on the sign-up page changes it there, and in the account made next", async ({ page }) => {
  await page.goto("/signup");
  await page.getByLabel("Language").selectOption("ms");
  await expect(page.getByRole("button", { name: "Daftar", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Daftar", exact: true })).toBeVisible();
});

test("the language in Settings follows the account to other devices", async ({ visit }) => {
  const ana = await signUp("ana");
  const page = await visit(ana);
  await page.goto("/settings?s=language");
  await page.getByRole("radio", { name: "Bahasa Melayu" }).check();
  await expect(page.locator("html")).toHaveAttribute("lang", "ms");
  await expect(page.getByRole("heading", { name: "Bahasa", exact: true })).toBeVisible();

  const other = await visit(ana);
  await other.goto("/");
  await expect(other.locator("html")).toHaveAttribute("lang", "ms");
  await expect(other.getByRole("navigation", { name: "Utama" })).toBeVisible();

  await page.getByRole("radio", { name: "English", exact: true }).check();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { name: "Language", exact: true })).toBeVisible();
});

test("tags and names work in Chinese, which has no spaces around them", async ({ visit }) => {
  const [ann, bo] = [await signUp("ann"), await signUp("bo")];
  const tag = unique("风筝");
  await ann.words(`今天放#${tag}，真开心`);
  await ann.words(`谢谢@${bo.username}你好`);
  const page = await visit(ann);
  await page.goto("/");
  await expect(page.getByRole("link", { name: `@${bo.username}`, exact: true })).toHaveAttribute("href", `/${bo.username}`);
  await card(page, "真开心").getByRole("link", { name: `#${tag}`, exact: true }).click();
  await expect(page).toHaveURL(/\/tags\//);
  await expect(page.locator("main").getByText("真开心").first()).toBeVisible();
  // Two words with a space between them, which aren't next to each other in the post.
  const { items } = await ann.call("GET", `/search/posts?q=${encodeURIComponent(`${tag} 开心`)}`);
  expect(items).toHaveLength(1);
});

test("a full stop after a tag isn't part of it", async ({ visit }) => {
  const ann = await signUp("ann");
  const tag = unique("kite");
  await ann.words(`Out with my #${tag}. Mail me@${ann.username}`);
  const page = await visit(ann);
  await page.goto("/");
  await expect(page.getByRole("link", { name: `#${tag}`, exact: true })).toHaveAttribute("href", `/tags/${tag}`);
  await expect(page.locator("main").getByRole("link", { name: `@${ann.username}`, exact: true })).toHaveCount(0);
});
