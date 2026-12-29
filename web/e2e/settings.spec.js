import { readFileSync } from "node:fs";
import { devices } from "@playwright/test";
import { CLIP, admin, card, expect, nav, signUp, test, unique } from "./support.js";

const PHONE = { viewport: { width: 390, height: 780 } };

/** Holds back the answer to requests that match until `let go` is called. */
async function hold(page, url, method = "GET") {
  let go;
  const until = new Promise((r) => (go = r));
  await page.route(url, async (route) => {
    if (route.request().method() === method) await until;
    await route.continue();
  });
  return go;
}

/** `n` people who follow `who`. */
async function followers(who, n) {
  const all = [];
  while (all.length < n) all.push(...(await Promise.all(Array.from({ length: Math.min(8, n - all.length) }, () => signUp("fan")))));
  for (const fan of all) await fan.follow(who);
  return all;
}

test("everyone in a long list of followers can be reached and found", async ({ visit }) => {
  test.slow();
  const [star, reader] = await Promise.all([signUp("star"), signUp("reader")]);
  const fans = await followers(star, 34);
  const page = await visit(reader);
  await page.goto(`/${star.username}`);
  await page.getByRole("button", { name: "34 followers" }).click();
  const list = page.getByRole("dialog", { name: "Followers" });
  await expect(list.getByRole("link")).toHaveCount(30);
  await list.getByRole("link").last().scrollIntoViewIfNeeded();
  await expect(list.getByRole("link")).toHaveCount(34);
  await list.getByRole("searchbox", { name: "Search people" }).fill(fans[0].username);
  await expect(list.getByRole("link")).toHaveCount(1);
  await list.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(list.getByRole("button", { name: "Following" })).toBeVisible();
  await expect.poll(async () => (await reader.call("GET", `/users/${fans[0].username}`)).follow_status).toBe("accepted");
});

test("unfollowing from your list can be taken back, and removing a follower asks first", async ({ visit }) => {
  const [me, friend, fan] = await Promise.all([signUp("me"), signUp("friend"), signUp("fan")]);
  await me.follow(friend);
  await fan.follow(me);
  const page = await visit(me);
  await page.goto(`/${me.username}`);
  await page.getByRole("button", { name: "1 following" }).click();
  const following = page.getByRole("dialog", { name: "Following" });
  await following.getByRole("button", { name: "Following", exact: true }).click();
  await following.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(following.getByRole("button", { name: "Following", exact: true })).toBeVisible();
  await following.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "1 follower", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Followers" });
  await box.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  expect((await fan.call("GET", `/users/${me.username}`)).follow_status).toBe("accepted");
  await box.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(box.getByText("Nobody yet.")).toBeVisible();
  expect((await fan.call("GET", `/users/${me.username}`)).follow_status).toBe("none");
});

test("a slow profile doesn't replace the one opened after it", async ({ visit }) => {
  const [slow, quick, me] = await Promise.all([signUp("slow"), signUp("quick"), signUp("me")]);
  await me.words(`@${slow.username} and @${quick.username}`);
  const page = await visit(me);
  const letGo = await hold(page, `**/api/users/${slow.username}`);
  await page.goto("/");
  const asked = page.waitForRequest((r) => r.url().endsWith(`/users/${slow.username}`));
  await page.getByRole("link", { name: `@${slow.username}` }).click();
  await asked;
  await page.goBack();
  await page.getByRole("link", { name: `@${quick.username}` }).click();
  await expect(page.locator(".username-text")).toHaveText(quick.username);
  const late = page.waitForResponse((r) => r.url().endsWith(`/users/${slow.username}`));
  letGo();
  await late;
  await page.waitForTimeout(300);
  await expect(page.locator(".username-text")).toHaveText(quick.username);
});

test("following someone in one place shows everywhere else", async ({ visit }) => {
  const [author, me] = await Promise.all([signUp("author"), signUp("me")]);
  const clip = await author.photo("A picture");
  await author.follow(me);
  const page = await visit(me);
  // The post's page remembers whether you follow its author.
  await page.goto(`/p/${clip.id}`);
  await page.evaluate(() => (window.same = true));
  await page.getByRole("link", { name: author.username }).first().click();
  await page.getByRole("button", { name: "Follow back" }).click();
  await expect(page.getByRole("button", { name: "Following", exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Notifications/ }).click();
  await page.locator(".notif", { hasText: "started following you" }).getByRole("button", { name: "Following" }).click();
  await expect(page.locator(".notif", { hasText: "started following you" }).getByRole("button", { name: "Follow back" })).toBeVisible();
  await page.locator(".notif", { hasText: "started following you" }).getByRole("link", { name: author.username }).first().click();
  await expect(page.getByRole("button", { name: "Follow back" })).toBeVisible();
  expect(await page.evaluate(() => window.same)).toBe(true);
});

test("going public asks first, and tells everyone who was waiting", async ({ visit }) => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  await hana.call("PATCH", "/me", { is_private: true });
  await ivo.follow(hana);
  const page = await visit(hana);
  await page.goto("/settings?s=privacy");
  const sw = page.locator("#set-private .switch");
  await sw.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  expect((await hana.call("GET", "/me")).is_private).toBe(true);
  await sw.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Go public" }).click();
  await expect.poll(async () => (await ivo.call("GET", `/users/${hana.username}`)).follow_status).toBe("accepted");
  // The request has turned into a follower, instead of asking about something that's settled.
  const kinds = async (who) => (await who.call("GET", "/notifications")).items.map((n) => n.kind);
  await expect.poll(() => kinds(hana)).toEqual(["follow"]);
  await expect.poll(() => kinds(ivo)).toEqual(["follow_accept"]);
});

test("a request answered in Settings isn't asked about again in Notifications", async ({ visit }) => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  await hana.call("PATCH", "/me", { is_private: true });
  await ivo.follow(hana);
  const page = await visit(hana);
  await page.goto("/settings?s=privacy&focus=requests");
  await page.locator("#set-requests").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No requests right now.")).toBeVisible();
  expect((await hana.call("GET", "/notifications")).items).toEqual([]);
});

test("someone who was banned after you blocked them can still be unblocked", async () => {
  const [me, troll, boss] = await Promise.all([signUp("me"), signUp("troll"), admin()]);
  await me.call("POST", `/users/${troll.username}/block`);
  await me.call("POST", `/users/${troll.username}/mute`);
  const { id } = await troll.call("GET", "/me");
  await boss.call("POST", `/admin/users/${id}/decide`, { action: "ban", reason: "spam" });
  await me.call("DELETE", `/users/${troll.username}/block`);
  await me.call("DELETE", `/users/${troll.username}/mute`);
  expect(await me.call("GET", "/me/blocked")).toEqual([]);
  expect(await me.call("GET", "/me/muted")).toEqual([]);
});

test("lists in Settings say when they couldn't load, and try again", async ({ visit }) => {
  const [me, pest] = await Promise.all([signUp("me"), signUp("pest")]);
  await me.call("POST", `/users/${pest.username}/block`);
  const page = await visit(me);
  const lists = /\/api\/me\/(blocked|sessions)$/;
  await page.route(lists, (route) => route.abort());
  await page.goto("/settings?s=people");
  const again = page.locator(".settings-panel").getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible();
  await expect(page.getByText("You haven't blocked anyone.")).toHaveCount(0);
  await page.goto("/settings?s=sessions");
  await expect(again).toBeVisible();
  await page.unroute(lists);
  await again.click();
  await expect(page.getByText("This device", { exact: true })).toBeVisible();
});

test("someone unmuted in Settings is back in the feed", async ({ visit }) => {
  const [me, loud] = await Promise.all([signUp("me"), signUp("loud")]);
  const words = `Hello again ${unique("x")}`;
  await loud.words(words);
  await me.follow(loud);
  await me.call("POST", `/users/${loud.username}/mute`);
  const page = await visit(me);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await nav(page, "Settings");
  await page.getByRole("button", { name: /^Blocked and muted/ }).click();
  await page.locator("#set-muted").getByRole("button", { name: "Unmute" }).click();
  await expect(page.getByText("You haven't muted anyone.")).toBeVisible();
  // Back to Home, which would show the list as it was left.
  await page.goBack();
  await page.goBack();
  await expect(card(page, words)).toBeVisible();
});

test("a change is confirmed where you are, and undone out loud when it fails", async ({ visit }) => {
  const me = await signUp("me");
  const page = await visit(me);
  await page.goto("/settings?s=notifications");
  // At the top of a page that's several screens long.
  await page.locator("#set-from").getByRole("radio", { name: "People I follow" }).click();
  await expect(page.locator(".toast")).toHaveText("Saved");
  await expect(page.locator(".toast")).toBeInViewport();

  await page.route("**/api/me", (route) => (route.request().method() === "PATCH" ? route.abort() : route.continue()));
  await page.locator("#set-from").getByRole("radio", { name: "Everyone" }).click();
  await expect(page.locator(".toast")).toContainText("Not saved");
  await expect(page.locator("#set-from").getByRole("radio", { name: "People I follow" })).toBeChecked();
});

test("switches answer at once, keep the keyboard's place, and save every change", async ({ visit }) => {
  const me = await signUp("me");
  await me.call("PATCH", "/me", { notify_email_off: [] });
  const page = await visit(me);
  await page.goto("/settings?s=notifications");
  const letGo = await hold(page, "**/api/me", "PATCH");
  const likes = page.getByRole("button", { name: "Likes: in app", exact: true });
  await likes.focus();
  await page.keyboard.press("Enter");
  await expect(likes).toHaveAttribute("aria-pressed", "false");
  await expect(likes).toBeFocused();
  await page.getByRole("button", { name: "Comments: in app", exact: true }).click();
  await page.getByRole("button", { name: "Reposts: email", exact: true }).click();
  letGo();
  await expect.poll(async () => (await me.call("GET", "/me")).notify_email_off).toEqual(["repost"]);
  expect((await me.call("GET", "/me")).notify_off.sort()).toEqual(["comment", "like"]);

  // Arrow keys move between choices, as in any group of radio buttons.
  await page.locator("#set-from").getByRole("radio", { name: "Everyone" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#set-from").getByRole("radio", { name: "People I follow" })).toBeFocused();
  await expect.poll(async () => (await me.call("GET", "/me")).notify_from).toBe("following");
});

test("profile changes that weren't saved are kept, and can be saved from anywhere", async ({ visit }) => {
  const me = await signUp("me");
  const page = await visit(me);
  await page.goto("/settings?s=profile");
  await page.getByLabel(/^Bio/).fill("Half a thought");
  // Something changed on another device meanwhile stays as it is.
  await me.call("PATCH", "/me", { pronouns: "they/them" });
  await page.getByRole("button", { name: /^Accessibility/ }).click();
  await expect(page.locator(".toast")).toContainText("Your profile changes aren't saved yet");
  await page.getByRole("button", { name: /^Edit profile/ }).click();
  await expect(page.getByLabel(/^Bio/)).toHaveValue("Half a thought");
  await nav(page, "Home");
  await page.locator(".toast").getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await me.call("GET", "/me")).bio).toBe("Half a thought");
  expect((await me.call("GET", "/me")).pronouns).toBe("they/them");
});

test("searching Settings finds what isn't a switch, and nothing that isn't there", async ({ visit }) => {
  const page = await visit(await signUp("me"));
  await page.goto("/settings");
  const box = page.getByRole("searchbox", { name: "Search settings" });
  const results = page.getByRole("group", { name: "Matching settings" });
  await box.fill("follow requests");
  await expect(results.getByText("Follow requests", { exact: true })).toHaveCount(0);
  await box.fill("help");
  await results.getByRole("link", { name: /Help and support/ }).click();
  await expect(page).toHaveURL(/\/help$/);
  await page.goBack();
  await box.fill("log out");
  await expect(results.getByRole("button", { name: "Log out", exact: true })).toBeVisible();
});

test("copy the link to a profile", async ({ visit }) => {
  const [me, pal] = await Promise.all([signUp("me"), signUp("pal")]);
  const page = await visit(me);
  for (const who of [me, pal]) {
    await page.goto(`/${who.username}`);
    await page.locator(".profile-head").getByRole("button", { name: "More options" }).click();
    await page.getByRole("menuitem", { name: "Copy profile link" }).click();
    await expect(page.locator(".toast")).toHaveText("Link copied");
  }
});

/** Makes saving account settings fail until `page.unroute` is called. */
const cantSave = (page) => page.route("**/api/me", (route) => (route.request().method() === "PATCH" ? route.abort() : route.continue()));

test("two quick choices that both fail go back to what's really set", async ({ visit }) => {
  const me = await signUp("me");
  const page = await visit(me);
  await page.goto("/settings?s=privacy");
  await cantSave(page);
  const sw = page.locator("#set-private input");
  await expect(sw).not.toBeChecked();
  await page.evaluate(() => {
    const input = document.querySelector("#set-private input");
    input.click();
    setTimeout(() => input.click(), 0);
  });
  await expect(page.locator(".toast")).toContainText("Not saved");
  await page.waitForTimeout(300);
  await expect(sw).not.toBeChecked(); // the account is public
  const mentions = page.locator("#set-mentions");
  await mentions.getByRole("radio", { name: "Everyone" }).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(mentions.getByRole("radio", { name: "Everyone" })).toBeChecked();
});

test("an account doesn't go public without saying who gets in, or ask twice", async ({ visit }) => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  await hana.call("PATCH", "/me", { is_private: true });
  await ivo.follow(hana);
  const page = await visit(hana);
  await page.goto("/settings?s=privacy");
  await expect(page.locator("#set-requests").getByRole("button", { name: "Confirm" })).toBeVisible();
  const sw = page.locator("#set-private .switch");
  const requests = "**/api/me/follow-requests";
  await page.route(requests, (route) => route.abort());
  await sw.click();
  await expect(page.locator(".toast")).toContainText("Not saved");
  expect((await hana.call("GET", "/me")).is_private).toBe(true);
  await page.unroute(requests);

  const letGo = await hold(page, requests);
  await sw.click();
  await sw.click();
  letGo();
  const box = page.getByRole("alertdialog");
  await box.getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(300);
  await expect(box).toHaveCount(0);
  await expect(page.locator("#set-private input")).toBeChecked();
});

test("everyone who follows while an account goes public gets in", async () => {
  const star = await signUp("star");
  const fans = await Promise.all(Array.from({ length: 10 }, () => signUp("fan")));
  for (let i = 0; i < 6; i++) {
    await star.call("PATCH", "/me", { is_private: true });
    const asked = fans.map(async (fan, k) => {
      await new Promise((r) => setTimeout(r, k * 2));
      await fan.follow(star);
    });
    await new Promise((r) => setTimeout(r, 8));
    await star.call("PATCH", "/me", { is_private: false });
    await Promise.all(asked);
    const status = await Promise.all(fans.map(async (fan) => (await fan.call("GET", `/users/${star.username}`)).follow_status));
    expect(status).toEqual(fans.map(() => "accepted"));
    await Promise.all(fans.map((fan) => fan.call("DELETE", `/users/${star.username}/follow`)));
  }
});

test("going public doesn't bring notifications of a kind that's turned off", async () => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  await hana.call("PATCH", "/me", { is_private: true, notify_off: ["follow"] });
  await ivo.follow(hana);
  await hana.call("PATCH", "/me", { is_private: false });
  expect((await hana.call("GET", "/notifications")).items).toEqual([]);
});

test("asking to follow again after leaving or being removed is news again", async () => {
  const [hana, ivo] = await Promise.all([signUp("hana"), signUp("ivo")]);
  await hana.call("PATCH", "/me", { is_private: true });
  const kinds = async (who) => (await who.call("GET", "/notifications")).items.map((n) => n.kind);
  const round = async () => {
    await ivo.follow(hana);
    expect(await kinds(ivo)).toEqual([]); // nothing left of last time
    expect(await kinds(hana)).toEqual(["follow_request"]);
    await hana.call("POST", `/me/follow-requests/${ivo.username}/accept`);
    expect(await kinds(ivo)).toEqual(["follow_accept"]);
    expect(await kinds(hana)).toEqual(["follow"]);
  };
  await round();
  await hana.call("DELETE", `/users/${ivo.username}/follower`);
  await round();
  await ivo.call("DELETE", `/users/${hana.username}/follow`);
  await round();
});

test("to someone you blocked, no part of your profile says you exist", async () => {
  const [me, pest] = await Promise.all([signUp("me"), signUp("pest")]);
  await me.call("POST", `/users/${pest.username}/block`);
  for (const part of ["", "/followers", "/following", "/posts", "/pinned", "/series", "/stories", "/highlights", "/met"]) {
    await expect(pest.call("GET", `/users/${me.username}${part}`), part).rejects.toThrow("answered 404");
  }
});

test("someone blocked while reporting them isn't shown as followed after unblocking", async ({ visit }) => {
  const [ada, me] = await Promise.all([signUp("ada"), signUp("me")]);
  const form = new FormData();
  form.append("file", new Blob([readFileSync(CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await ada.call("POST", "/media", form);
  await expect.poll(async () => (media = await ada.call("GET", `/media/${media.id}`)).status ?? "ready", { timeout: 30_000 }).not.toBe("processing");
  const post = await ada.call("POST", "/posts", { kind: "video", title: "A walk", caption: "", media_ids: [media.id] });
  await me.follow(ada);
  const page = await visit(me);
  await page.goto(`/p/${post.id}`);
  const button = page.locator(".watch-follow");
  await expect(button).toHaveText("Following");
  await page.locator(".watch-actions .post-menu").getByRole("button").click();
  await page.getByRole("menuitem", { name: /^Report/ }).click();
  await page.getByRole("radio", { name: "Spam" }).click();
  await page.getByRole("button", { name: "Submit report" }).click();
  await page.getByRole("button", { name: `Block ${ada.username}` }).click();
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await nav(page, "Settings");
  await page.getByRole("button", { name: /^Blocked and muted/ }).click();
  await page.locator("#set-blocked").getByRole("button", { name: "Unblock" }).click();
  await expect(page.getByText("You haven't blocked anyone.")).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(button).toHaveText("Follow");
});

test("leaving while the profile saves doesn't say it isn't saved, unless that fails", async ({ visit }) => {
  const me = await signUp("me");
  const page = await visit(me);
  await page.goto("/settings?s=profile");
  let letGo = await hold(page, "**/api/me", "PATCH");
  await page.getByLabel(/^Bio/).fill("All of a thought");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByRole("button", { name: /^Accessibility/ }).click();
  await page.waitForTimeout(300);
  expect(await page.locator(".toast.has-action").count()).toBe(0); // it would go away by itself
  letGo();
  await expect.poll(async () => (await me.call("GET", "/me")).bio).toBe("All of a thought");
  await page.unroute("**/api/me");

  await page.getByRole("button", { name: /^Edit profile/ }).click();
  await cantSave(page);
  await page.getByLabel(/^Bio/).fill("Another one");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByRole("button", { name: /^Accessibility/ }).click();
  await expect(page.locator(".toast")).toContainText("Your profile changes aren't saved yet");
  await page.getByRole("button", { name: /^Edit profile/ }).click();
  await expect(page.getByLabel(/^Bio/)).toHaveValue("Another one");
});

test("a name saved from the reminder is in the feed too", async ({ visit }) => {
  const me = await signUp("me");
  const words = `My own ${unique("x")}`;
  await me.words(words);
  const page = await visit(me);
  await page.goto("/");
  await expect(card(page, words)).toBeVisible();
  await nav(page, "Settings");
  await page.getByRole("button", { name: /^Edit profile/ }).click();
  await page.getByLabel("Name", { exact: true }).fill("Someone New");
  await page.getByRole("button", { name: /^Accessibility/ }).click();
  await page.locator(".toast").getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".toast")).toHaveText("Saved");
  for (let i = 0; i < 3 && new URL(page.url()).pathname !== "/"; i++) await page.goBack();
  await expect(card(page, words)).toContainText("Someone New");
});

test.describe("on a phone", () => {
  test.use({ ...PHONE, userAgent: devices["Pixel 7"].userAgent });

  test("Edit profile opens the form, and Back goes where you came from", async ({ visit }) => {
    const me = await signUp("me");
    const page = await visit(me);
    await page.setViewportSize(PHONE.viewport);
    await page.goto(`/${me.username}`);
    await page.getByRole("link", { name: "Edit profile" }).click();
    await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
    const up = page.locator(".settings-back");
    await up.click();
    await expect(page.getByRole("searchbox", { name: "Search settings" })).toBeVisible();
    await page.goBack();
    await expect(page.locator(".username-text")).toHaveText(me.username);
  });

  test("a section opens at its top, and Back returns to the same place in the list", async ({ visit }) => {
    const page = await visit(await signUp("me"));
    await page.setViewportSize({ width: 390, height: 500 });
    await page.goto("/settings");
    const row = page.getByRole("button", { name: "Notifications", exact: true });
    await row.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, 300));
    await row.click();
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeInViewport();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(20);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator(".settings-back").click();
    await expect(row).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    // One step back from the list leaves Settings, rather than opening the section again.
    await page.goto("/help");
    await page.goto("/settings");
    await page.getByRole("button", { name: /^Privacy/ }).first().click();
    await page.locator(".settings-back").click();
    await expect(row).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/help$/);
  });
});
