import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";

const API = (process.env.E2E_API_URL || "http://localhost:8000").replace(/\/$/, "");
const file = (path) => fileURLToPath(new URL(path, import.meta.url));

export const PHOTO = file("./fixtures/photo.jpg");
export const CLIP = file("../../scripts/fixtures/clip.mp4");
export const LONG_CLIP = file("../../scripts/fixtures/long-clip.mp4");
export const PASSWORD = "password123";
export const unique = (name) => `${name}_${Math.random().toString(36).slice(2, 9)}`;

// Everyone in the tests is at an address of their own, as people are, so a busy run doesn't use up
// one visitor's share of nginx's limits, or of the new accounts one address can make in an hour.
// It's believed only where TRUSTED_PROXIES allows it.
const address = () => ({ "X-Forwarded-For": `198.18.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}` });

/** Calls the API directly, to set a test up without clicking through it. */
export async function call(method, path, body, token) {
  // Without a token it's someone signing up or in; the limits for the rest are per account.
  const headers = token ? {} : address();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API}/api${path}`, { method, headers, body: body instanceof FormData ? body : body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

function asPerson(username, token, extra = {}) {
  return {
    username,
    token,
    call: (method, path, body) => call(method, path, body, token),
    follow: (other) => call("POST", `/users/${other.username}/follow`, undefined, token),
    words: (caption) => call("POST", "/posts", { kind: "text", caption, media_ids: [] }, token),
    async photo(caption) {
      const form = new FormData();
      form.append("file", new Blob([readFileSync(PHOTO)], { type: "image/jpeg" }), "photo.jpg");
      const media = await call("POST", "/media", form, token);
      return call("POST", "/posts", { kind: "photo", caption, media_ids: [media.id] }, token);
    },
    ...extra,
  };
}

/** A new account with a name nobody else in the run has. */
export async function signUp(name, more = {}) {
  const username = unique(name);
  const email = `${username}@test.com`;
  const r = await call("POST", "/auth/register", { email, password: PASSWORD, username, display_name: name[0].toUpperCase() + name.slice(1), ...more });
  return asPerson(username, r.token, { email });
}

/** The admin account named in ADMIN_EMAILS, made the first time it's needed. */
export async function admin() {
  const email = "admin@test.com";
  const login = () => call("POST", "/auth/login", { identifier: email, password: PASSWORD });
  let r = await login().catch(() => null);
  if (!r) {
    r = await call("POST", "/auth/register", { email, password: PASSWORD, username: unique("admin"), display_name: "Admin" })
      // Two tests can get here together; the slower one logs in to the account the other made.
      .catch(login);
    if (r.dev_email_link) await call("POST", "/auth/email/verify", { token: new URL(r.dev_email_link).searchParams.get("token") });
  }
  const me = await call("GET", "/me", undefined, r.token);
  if (me.role !== "admin") throw new Error("Start the API with ADMIN_EMAILS=admin@test.com");
  return asPerson(me.username, r.token);
}

/** Anything that should never happen on any page, whatever the test is about. */
function watch(page, problems) {
  // Safari's way of saying that leaving the page cut a request short.
  const cut = (e) => e.message.includes(page.context().browser()?.browserType().name() === "webkit" ? "due to access control checks" : "\0");
  page.on("pageerror", (e) => cut(e) || problems.push(`Uncaught error on ${page.url()}: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // Failed requests are covered below, where the status is known.
    if (text.startsWith("Failed to load resource")) return;
    problems.push(`Console error on ${page.url()}: ${text}`);
  });
  page.on("response", (r) => r.status() >= 500 && problems.push(`${r.request().method()} ${r.url()} answered ${r.status()}`));
}

/**
 * `visit(person)` opens a separate browser signed in as them (or as a visitor when left out).
 * Every page fails the test if it throws, logs an error, breaks the content security policy or
 * gets a 5xx. A test that causes one on purpose removes it from `problems`.
 */
export const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  problems: async ({}, use) => {
    const problems = [];
    await use(problems);
    expect(problems, "errors seen in the browser").toEqual([]);
  },
  page: async ({ page, problems }, use) => {
    watch(page, problems);
    await use(page);
  },
  visit: async ({ browser, problems, contextOptions }, use, info) => {
    const open = [];
    await use(async (person) => {
      const context = await browser.newContext({ ...info.project.use, ...contextOptions, extraHTTPHeaders: address() });
      open.push(context);
      // Only on the first load, so logging out in a test stays logged out.
      if (person) await context.addInitScript((t) => {
        if (sessionStorage.getItem("e2e")) return;
        sessionStorage.setItem("e2e", "1");
        localStorage.setItem("token", t);
      }, person.token);
      const page = await context.newPage();
      watch(page, problems);
      return page;
    });
    await Promise.all(open.map((c) => c.close()));
  },
});

export { expect };

/** The card of a post in a feed, found by its words. */
export const card = (page, words) => page.locator("article.post-card", { hasText: words });

/** Goes to a page with the app's own links, keeping what's in memory (unlike page.goto). */
export const nav = (page, name) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true }).click();

/** Two people in a chat that is already encrypted: both have opened Messages. `before(chat, ada, bob)` runs while it isn't. */
export async function encryptedChat(visit, before) {
  const [ada, bob] = await Promise.all([signUp("ada"), signUp("bob")]);
  const chat = await ada.call("POST", "/conversations", { usernames: [bob.username] });
  await before?.(chat, ada, bob);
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
