import { card, expect, nav, signUp, test, unique } from "./support.js";

test("likes, saves and reposts last, and the feed agrees after going back", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  await reader.follow(author);
  const words = `A walk by the canal ${unique("f")}`;
  const post = await author.words(words);
  const page = await visit(reader);
  await page.goto("/");
  await card(page, words).locator(".tp-text").click();
  await expect(page).toHaveURL(new RegExp(post.id));

  const detail = page.locator(".tp-focus");
  await detail.getByRole("button", { name: "Like", exact: true }).click();
  await detail.getByRole("button", { name: "Save", exact: true }).click();
  await detail.getByRole("button", { name: "Repost", exact: true }).click();
  await expect(detail.getByRole("button", { name: "Undo repost" })).toBeVisible();
  await expect(page.getByText("Reposted to your profile")).toBeVisible();
  await expect(detail.locator(".tp-stats")).toContainText("1 Like");

  await page.goBack();
  await expect(card(page, words).first().getByRole("button", { name: "Unlike" })).toBeVisible();
  await expect(card(page, words).first().getByRole("button", { name: "Unsave" })).toBeVisible();

  await page.goto(`/${reader.username}?tab=saved`);
  await expect(page.getByText(words)).toBeVisible();
  await page.getByRole("button", { name: "More kinds of posts" }).click();
  await page.getByRole("menuitem", { name: "Reposts" }).click();
  await expect(page.getByRole("button", { name: "Reposts, more kinds of posts" })).toBeVisible();
  await expect(page.getByText(words)).toBeVisible();
});

test("comment, reply, like, delete and undo", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  const post = await author.words("What are you reading?");
  const a = await visit(author);
  const r = await visit(reader);
  await r.goto(`/p/${post.id}`);
  await r.getByLabel("Add a comment").fill("A book about moss");
  await r.getByRole("button", { name: "Post", exact: true }).click();
  await expect(r.locator(".comment", { hasText: "A book about moss" })).toBeVisible();
  await expect(r.getByLabel("Add a comment")).toHaveValue("");

  await a.goto(`/p/${post.id}`);
  const comment = a.locator(".comment", { hasText: "A book about moss" });
  await comment.getByRole("button", { name: "Like comment" }).click();
  await expect(comment).toContainText("1 like");
  await comment.getByRole("button", { name: "Reply", exact: true }).click();
  await a.getByLabel(`Reply to ${reader.username}`).fill("Which one?");
  await a.getByRole("button", { name: "Post", exact: true }).click();
  await expect(a.locator(".comment.reply", { hasText: "Which one?" })).toBeVisible();

  await r.reload();
  await r.getByRole("button", { name: /View replies \(1\)/ }).click();
  await expect(r.locator(".comment.reply", { hasText: "Which one?" })).toBeVisible();
  const mine = r.locator(".comment:not(.reply)", { hasText: "A book about moss" });
  await mine.getByRole("button", { name: "Comment options" }).first().click();
  await r.getByRole("menuitem", { name: "Delete" }).click();
  await expect(mine).toHaveCount(0);
  await r.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(mine).toBeVisible();
  await mine.getByRole("button", { name: "Comment options" }).first().click();
  await r.getByRole("menuitem", { name: "Delete" }).click();
  await expect(r.getByText("No comments yet.", { exact: false })).toBeVisible();
  await expect(r.locator(".tp-focus .act-comment")).toHaveText("");
});

test("quote someone's post", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  const words = `Moss is underrated ${unique("q")}`;
  const post = await author.words(words);
  const page = await visit(reader);
  await page.goto(`/p/${post.id}`);
  await page.locator(".tp-focus").getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("dialog", { name: "Share" }).getByRole("button", { name: /Quote/ }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await expect(box).toContainText(words);
  await box.getByPlaceholder("What's on your mind?").fill("Agreed");
  await box.locator(".cr-head").getByRole("button", { name: "Post", exact: true }).click();
  await expect(page.locator(".tp-focus-text")).toHaveText("Agreed");
  await expect(page.locator(".tp-focus")).toContainText(words);
});

test("find people, posts and tags", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("finch"), signUp("reader")]);
  const tag = unique("tag").replace("_", "");
  const post = await author.words(`Look up #${tag}`);
  const page = await visit(reader);
  await page.goto("/search");
  await page.getByRole("searchbox", { name: "Search" }).fill(author.username);
  await expect(page.locator(".top-people")).toContainText(author.username);
  await page.getByRole("searchbox", { name: "Search" }).fill(`#${tag}`);
  await page.getByRole("link", { name: new RegExp(`#${tag}`) }).first().click();
  await expect(page).toHaveURL(`/tags/${tag}`);
  await expect(page).toHaveTitle(`#${tag} · Human`);
  await page.locator(`a[href="/p/${post.id}"]`).first().click();
  await expect(page.locator(".tp-focus-text")).toContainText(`#${tag}`);
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole("searchbox", { name: "Search" }), "the search is still there").toHaveValue(`#${tag}`);
});

test("explore shows new posts, and each kind has its own view", async ({ visit }) => {
  const [author, reader] = await Promise.all([signUp("author"), signUp("reader")]);
  await author.photo("Low tide");
  const page = await visit(reader);
  await page.goto("/");
  await nav(page, "Explore");
  await expect(page.locator('main a[href^="/p/"]').first()).toBeVisible();
  for (const kind of ["Photos", "Words", "Videos"]) {
    await page.getByRole("tab", { name: kind }).click();
    await expect(page.getByRole("tab", { name: kind })).toHaveAttribute("aria-selected", "true");
  }
});

test("a list that fails to load can be tried again", async ({ visit, problems }) => {
  const author = await signUp("author");
  const words = `Back again ${unique("r")}`;
  await author.words(words);
  const page = await visit(author);
  await page.route("**/api/feed?*", (route) => route.fulfill({ status: 500, json: { error: "Something went wrong" } }));
  await page.goto("/");
  const again = page.getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible();
  await page.unroute("**/api/feed?*");
  await again.click();
  await expect(card(page, words)).toBeVisible();
  // Those failures were made on purpose.
  problems.splice(0, problems.length, ...problems.filter((p) => !p.includes("/api/feed?")));
});

test("bad addresses say so, and Back from a shared link stays in the app", async ({ visit }) => {
  const author = await signUp("author");
  const post = await author.words("Straight from a link");
  const page = await visit(author);
  await page.goto("/no/such/page");
  await expect(page.getByRole("main")).toContainText(/isn't here|not found|doesn't exist|can't find/i);
  await page.goto("/nobody_has_this_name_1");
  await expect(page.getByRole("heading", { name: "That account doesn't exist" })).toBeVisible();
  await page.goto("/p/00000000-0000-0000-0000-000000000000");
  await expect(page.getByRole("heading", { name: "This post isn't here" })).toBeVisible();

  const fresh = await visit(author);
  await fresh.goto(`/p/${post.id}`);
  await fresh.getByRole("button", { name: "Back", exact: true }).click();
  await expect(fresh).toHaveURL(/\/$/);
});

test("an answer that breaks off halfway counts as failed, not as empty", async ({ visit }) => {
  const page = await visit(await signUp("ivy"));
  await page.route("**/api/notifications*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: '[{"id":' }));
  await page.goto("/activity");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("your own comment isn't there twice after loading the rest", async ({ visit }) => {
  const ann = await signUp("ann");
  const post = await ann.photo("Long talk");
  for (let i = 1; i <= 31; i++) await ann.call("POST", `/posts/${post.id}/comments`, { body: `Remark ${i}.` });
  const page = await visit(ann);
  await page.goto(`/p/${post.id}`);
  await expect(page.getByText("Remark 30.")).toBeVisible();
  await page.getByPlaceholder("Add a comment…").fill("My two cents");
  await page.getByPlaceholder("Add a comment…").press("Enter");
  await expect(page.locator(".comment", { hasText: "My two cents" })).toHaveCount(1);
  await page.getByRole("button", { name: "Load more comments" }).click();
  await expect(page.getByText("Remark 31.")).toBeVisible();
  await expect(page.locator(".comment", { hasText: "My two cents" })).toHaveCount(1);
});

test("search forgives typos and says what it looked for", async ({ visit }) => {
  const letters = unique("").replace(/[^a-z]/g, "") + "wolf";
  const [author, reader] = await Promise.all([signUp(`heron${letters}`), signUp("reader")]);
  const post = await author.words(`Paddling to the ${letters}lagoon at dawn`);
  await author.words(`The ${letters}lagoon again`);
  const page = await visit(reader);
  await page.goto("/search");
  const box = page.getByRole("searchbox", { name: "Search" });
  await box.fill(`dawn ${letters}lagon`);
  await expect(page.locator(".search-note")).toContainText(`Showing results for dawn ${letters}lagoon instead`);
  await expect(page.locator(`a[href="/p/${post.id}"]`)).toBeVisible();
  await box.fill(`dawn ${letters}lagoon`);
  await expect(page.locator(`a[href="/p/${post.id}"]`)).toBeVisible();
  await expect(page.locator(".search-note")).toHaveCount(0);
  // The order can be changed, and stays while reading on from a post.
  await box.fill(`${letters}lagoon`);
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === `${letters}lagoon`); // a new search starts at Top
  await page.getByRole("tab", { name: "Words" }).click();
  await page.getByRole("button", { name: "Newest" }).click();
  await expect(page.locator(".words-card").first()).toContainText("again");
  await box.fill(`hreon${letters}`);
  await expect(page.locator(".top-people")).toContainText(author.username);
  await expect(page.locator(".search-note")).toContainText("These names are close");
});

test("Explore can show the newest posts first", async ({ visit }) => {
  const author = await signUp("wren");
  const words = unique("just now");
  await author.words(words);
  // More than a page, so there's a place in the popular list that mustn't be used in the new one.
  for (let i = 0; i < 25; i++) await author.words(`${words} ${i}`);
  const page = await visit();
  const asked = [];
  page.on("request", (r) => r.url().includes("/api/explore") && r.url().includes("sort=new") && asked.push(new URL(r.url()).searchParams.get("offset")));
  await page.goto("/explore?type=words");
  await expect(page.locator(".words-card").first()).toBeVisible();
  await page.getByRole("button", { name: "Newest" }).click();
  await expect(page).toHaveURL(/sort=new/);
  await expect(page.locator(".words-grid")).toContainText(words);
  // The popular posts, still on screen for a moment, can have the same words.
  await expect.poll(() => asked[0]).toBe("0");
});
