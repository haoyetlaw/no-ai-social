import { readFileSync } from "node:fs";
import { call, CLIP, expect, PHOTO, signUp, test } from "./support.js";

async function upload(person, path = PHOTO, type = "image/jpeg") {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(path)], { type }), path.split("/").pop());
  return call("POST", "/media", form, person.token);
}
const story = async (person, caption, more = {}) => (await person.call("POST", "/stories", { media_id: (await upload(person)).id, caption, ...more })).id;
const idOf = async (person) => (await person.call("GET", "/me")).id;

async function openCreate(page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Add to your story" }).first().click();
  return page.getByRole("dialog", { name: "Create" });
}
async function pick(page, box, files) {
  const chooser = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Select from your device" }).click();
  await (await chooser).setFiles(files);
}

test("a story in words, on a background of your choice", async ({ visit }) => {
  const [mia, noa] = await Promise.all([signUp("mia"), signUp("noa")]);
  const page = await visit(mia);
  const box = await openCreate(page);
  await box.getByRole("button", { name: "Write something" }).click();
  const editor = page.getByRole("dialog", { name: "Write a story" });
  await expect(editor.getByRole("button", { name: "Done" })).toBeDisabled();
  await editor.getByLabel("Your text").fill("Back in the studio");
  // Dark words on a light background, without having to pick the color.
  await editor.getByRole("button", { name: "Cream" }).click();
  await expect(editor.getByRole("button", { name: "Cream" })).toHaveAttribute("aria-pressed", "true");
  await expect(editor.getByRole("group", { name: "Color" }).getByRole("button", { name: "Black" })).toHaveAttribute("aria-pressed", "true");
  await editor.getByRole("button", { name: "Done" }).click();
  await box.getByRole("button", { name: "Edit", exact: false }).first().click();
  await expect(editor.getByLabel("Text: Back in the studio")).toBeVisible();
  await editor.getByRole("button", { name: "Cancel" }).click();
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByRole("button", { name: "Your story", exact: true })).toBeVisible();
  const [made] = await noa.call("GET", `/users/${mia.username}/stories`);
  expect(made).toMatchObject({ media_type: "image", alt: "Back in the studio", close_friends: false });
});

test("several stories at once, each with its own caption", async ({ visit }) => {
  const mia = await signUp("mia");
  const page = await visit(mia);
  const box = await openCreate(page);
  await pick(page, box, [PHOTO, CLIP, PHOTO]);
  const caption = box.getByLabel("Caption");
  await caption.fill("First");
  await box.getByRole("button", { name: "Next" }).click();
  await expect(caption).toHaveValue("");
  await caption.fill("Second");
  await box.getByRole("button", { name: "Next" }).click();
  await caption.fill("Third");
  // The captions stay with their stories when the order changes.
  await box.locator(".cr-thumb").nth(2).hover();
  await box.getByRole("button", { name: "Move item 3 left" }).click();
  await box.locator(".cr-thumb").nth(1).hover();
  await box.getByRole("button", { name: "Move item 2 left" }).click();
  await expect(caption).toHaveValue("Third");
  await box.locator(".cr-thumb").nth(1).hover();
  await box.getByRole("button", { name: "Remove item 2" }).click();
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByRole("button", { name: "Your story", exact: true })).toBeVisible();
  const made = await mia.call("GET", `/users/${mia.username}/stories`);
  expect(made.map((s) => s.caption)).toEqual(["Third", "Second"]);
});

test("a story for close friends only shows for them", async ({ visit }) => {
  const [mia, noa, ivo] = await Promise.all([signUp("mia"), signUp("noa"), signUp("ivo")]);
  await Promise.all([noa.follow(mia), ivo.follow(mia)]);
  const page = await visit(mia);
  const box = await openCreate(page);
  await pick(page, box, PHOTO);
  await box.getByRole("radio", { name: "Close friends" }).check();
  const list = page.getByRole("dialog", { name: "Close friends" }); // opens by itself while it's empty
  await list.getByRole("checkbox", { name: noa.username }).check();
  await list.getByRole("button", { name: "Done" }).click();
  await expect(box.getByRole("radio", { name: "Close friends (1)" })).toBeChecked();
  await box.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByText("Added to your story for close friends")).toBeVisible();

  const [close, other] = [await visit(noa), await visit(ivo)];
  await close.goto("/");
  await close.getByRole("button", { name: `${mia.username}'s story, new, Close friends` }).click();
  await expect(close.locator(".story-viewer .story-close")).toHaveText("Close friends");
  await other.goto("/");
  await expect(other.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(other.getByRole("button", { name: `${mia.username}'s story` })).toHaveCount(0);
  await other.goto(`/${mia.username}`);
  await expect(other.locator(".profile-head .username")).toContainText(mia.username);
  await expect(other.locator(".profile-story")).toHaveCount(0);
});

test("a profile's photo opens its stories, from the first unseen one", async ({ visit }) => {
  const [mia, noa] = await Promise.all([signUp("mia"), signUp("noa")]);
  const first = await story(mia, "One");
  await story(mia, "Two", { alt: "Hills at dawn" });
  await noa.call("POST", `/stories/${first}/view`);
  const page = await visit(noa);
  await page.goto(`/${mia.username}`);
  await page.getByRole("button", { name: `${mia.username}'s story, new` }).click();
  const viewer = page.locator(".story-viewer");
  await expect(viewer.locator(".story-caption")).toHaveText("Two");
  await expect(viewer.getByAltText("Hills at dawn")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: `${mia.username}'s story`, exact: true })).toHaveClass(/seen/);
});

test("going on to the next person starts at their first unseen story", async ({ visit }) => {
  const [mia, ana, noa] = await Promise.all([signUp("mia"), signUp("ana"), signUp("noa")]);
  await Promise.all([noa.follow(mia), noa.follow(ana)]);
  const seen = await story(ana, "Ana one");
  await story(ana, "Ana two");
  await story(mia, "Mia one"); // the newest, so first in the row
  await noa.call("POST", `/stories/${seen}/view`);
  const page = await visit(noa);
  await page.goto("/");
  await page.getByRole("button", { name: `${mia.username}'s story, new` }).click();
  const caption = page.locator(".story-viewer .story-caption");
  await expect(caption).toHaveText("Mia one");
  await page.locator(".story-viewer").getByRole("button", { name: "Pause" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(caption).toHaveText("Ana two");
});

test("undo after deleting a story", async ({ visit }) => {
  const mia = await signUp("mia");
  await story(mia, "Oops");
  const page = await visit(mia);
  await page.goto("/");
  await page.getByRole("button", { name: "Your story", exact: true }).click();
  await page.locator(".story-viewer").getByRole("button", { name: "Delete" }).click();
  await expect(page.locator(".story-viewer")).toHaveCount(0);
  await expect(page.locator(".story-tray").getByRole("button", { name: "Add to your story" })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Your story", exact: true })).toBeVisible();
});

test("make a highlight, then change its order, cover and stories", async ({ visit }) => {
  const mia = await signUp("mia");
  for (const c of ["A", "B", "C"]) await story(mia, c);
  const page = await visit(mia);
  await page.goto(`/${mia.username}`);
  await page.getByRole("button", { name: "New highlight" }).click();
  const make = page.getByRole("dialog", { name: "New highlight" });
  await make.getByLabel("Highlight name").fill("Best");
  const all = make.locator(".archive-grid .arch");
  await expect(all).toHaveCount(3); // newest first: C, B, A
  await all.nth(0).click();
  await all.nth(2).click();
  await make.getByRole("button", { name: "Create" }).click();
  await page.getByRole("button", { name: "Best" }).click();
  const viewer = page.locator(".story-viewer");
  await expect(viewer.locator(".story-caption")).toHaveText("C");

  // It waits while the menu is open, and opening it leaves everything where it was.
  await viewer.getByRole("button", { name: "Highlight options" }).click();
  const at = await viewer.locator(".bar div").first().getAttribute("style");
  await page.waitForTimeout(500);
  expect(await viewer.locator(".bar div").first().getAttribute("style")).toBe(at);
  expect(await viewer.locator(".story-frame").evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([0, 0]);
  await page.getByRole("menuitem", { name: "Edit highlight" }).click();
  const edit = page.getByRole("dialog", { name: "Edit highlight" });
  await edit.locator(".archive-grid .arch").nth(1).click();
  await edit.getByRole("button", { name: "Story 3", exact: true }).click();
  await edit.getByRole("button", { name: "Move left" }).click();
  await edit.getByRole("button", { name: "Move left" }).click();
  await edit.getByRole("button", { name: "Use as cover" }).click();
  await expect(edit.getByRole("button", { name: "Story 1, the cover" })).toBeVisible();
  await edit.getByRole("button", { name: "Story 3", exact: true }).click();
  await edit.getByRole("button", { name: "Take out" }).click();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toHaveCount(0);
  const [h] = await mia.call("GET", `/users/${mia.username}/highlights`);
  const { stories } = await mia.call("GET", `/highlights/${h.id}`);
  expect(stories.map((s) => s.caption)).toEqual(["B", "C"]);
  expect(h.cover_url.split("?")[0]).toBe((stories[0].thumb_url || stories[0].url).split("?")[0]);
});

test("old stories are in the archive, by day", async ({ visit }) => {
  const mia = await signUp("mia");
  await story(mia, "Early");
  await story(mia, "Late", { close_friends: true });
  const page = await visit(mia);
  await page.goto(`/${mia.username}`);
  await page.getByRole("button", { name: "Story archive" }).click();
  const archive = page.getByRole("dialog", { name: "Story archive" });
  await archive.getByRole("button", { name: /^Open story 2/ }).click();
  await expect(page.locator(".story-viewer .story-caption")).toHaveText("Late");
  await page.keyboard.press("Escape");
  await expect(archive).toBeVisible();
});

test("close friends can be changed in Settings", async ({ visit }) => {
  const [mia, noa] = await Promise.all([signUp("mia"), signUp("noa")]);
  const page = await visit(mia);
  await page.goto("/settings?s=privacy");
  await page.getByRole("button", { name: "Close friends" }).click();
  const list = page.getByRole("dialog", { name: "Close friends" });
  await expect(list).toContainText("Nobody follows you yet");
  await list.getByLabel("Search people").fill(noa.username);
  await list.getByRole("checkbox", { name: noa.username }).check();
  await expect.poll(async () => (await mia.call("GET", "/me/close-friends")).map((u) => u.id)).toEqual([await idOf(noa)]);
});

/* Someone with stories, and someone who follows them. */
async function pair(...captions) {
  const [mia, noa] = await Promise.all([signUp("mia"), signUp("noa")]);
  await noa.follow(mia);
  for (const c of captions) await story(mia, c);
  return [mia, noa];
}
const caption = (page) => page.locator(".story-viewer .story-caption");
const watch = async (page, person) => {
  await page.goto("/");
  await page.getByRole("button", { name: `${person.username}'s story` }).click();
};

test("with less motion, a story stays after a reply or a reaction", async ({ visit }) => {
  const [mia, noa] = await pair("One", "Two");
  const page = await visit(noa);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await watch(page, mia);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Like story" }).click();
  await expect(page.getByText(`Sent to ${mia.username}`)).toBeVisible();
  const box = page.getByLabel(`Reply to ${mia.username}`);
  await box.focus();
  await box.blur();
  await page.waitForTimeout(5500);
  await expect(caption(page)).toHaveText("One");
});

test("going on while writing a reply doesn't leave the next story waiting", async ({ visit }) => {
  const [mia, noa] = await pair("One", "Two");
  const page = await visit(noa);
  await watch(page, mia);
  await page.getByLabel(`Reply to ${mia.username}`).fill("Where is");
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next story" }).click();
  await expect(caption(page)).toHaveText("Two");
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
});

test("a new story elsewhere doesn't change what's being watched", async ({ visit }) => {
  const [mia, noa] = await pair("Mia one");
  const page = await visit(noa);
  await watch(page, mia);
  await expect(caption(page)).toHaveText("Mia one");
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await story(noa, "Mine");
  const loaded = page.waitForResponse(/stories\/feed/);
  await page.evaluate(() => window.dispatchEvent(new Event("stories-changed")));
  await loaded;
  await expect(page.locator(".story-tray .story-add-small")).toBeAttached();
  await expect(caption(page)).toHaveText("Mia one");
});

test("a story that can't load says so, waits, and isn't counted as seen", async ({ visit }) => {
  const [mia, noa] = await pair("One", "Two");
  const page = await visit(noa);
  let cut = true;
  await page.route("**/media/images/**", (route) => (cut ? route.abort("connectionreset") : route.continue()));
  await watch(page, mia);
  const viewer = page.locator(".story-viewer");
  await expect(viewer.getByRole("alert")).toContainText("Couldn't load this story");
  await page.waitForTimeout(5500);
  await expect(caption(page)).toHaveText("One");
  expect((await noa.call("GET", `/users/${mia.username}/stories`)).map((s) => s.seen)).toEqual([false, false]);
  cut = false;
  await viewer.getByRole("button", { name: "Try again" }).click();
  await expect(viewer.getByRole("alert")).toHaveCount(0);
  await expect.poll(async () => (await noa.call("GET", `/users/${mia.username}/stories`))[0].seen).toBe(true);
});

test("stories wait while another app is in front", async ({ visit }) => {
  const [mia, noa] = await pair("One", "Two");
  const page = await visit(noa);
  await watch(page, mia);
  const put = (hidden) => page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { get: () => h, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await expect(caption(page)).toHaveText("One");
  await put(true);
  await page.waitForTimeout(5500);
  await expect(caption(page)).toHaveText("One");
  await put(false);
  await expect(caption(page)).toHaveText("Two");
});

test("losing the connection doesn't empty the row of stories", async ({ visit }) => {
  const [mia, noa] = await pair("One");
  const page = await visit(noa);
  await watch(page, mia);
  await expect(caption(page)).toHaveText("One");
  await page.context().setOffline(true);
  const failed = page.waitForEvent("requestfailed", (r) => r.url().includes("/stories/feed"));
  await page.keyboard.press("Escape");
  await failed;
  await page.waitForTimeout(300);
  await expect(page.getByRole("button", { name: `${mia.username}'s story` })).toBeVisible();
});

test("viewers that can't load aren't called none, and a highlight is made once", async ({ visit }) => {
  const [mia, noa] = await pair("One");
  const [{ id }] = await noa.call("GET", `/users/${mia.username}/stories`);
  await noa.call("POST", `/stories/${id}/view`);
  const page = await visit(mia);
  let cut = true;
  await page.route("**/viewers", (route) => (cut ? route.fulfill({ status: 409, body: "{}" }) : route.continue()));
  await page.goto("/");
  await page.getByRole("button", { name: "Your story", exact: true }).click();
  await page.getByRole("button", { name: "Viewers", exact: true }).click();
  const list = page.getByRole("dialog", { name: "Viewers" });
  await expect(list.getByRole("alert")).toBeVisible();
  await expect(page.getByText("No views yet")).toHaveCount(0);
  cut = false;
  await list.getByRole("button", { name: "Try again" }).click();
  await expect(list).toContainText(noa.username);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Highlight", exact: true }).click();
  await page.getByLabel("New highlight name").fill("Best");
  await page.getByRole("button", { name: "Create", exact: true }).last().dblclick();
  await expect(page.getByText("Created Best")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await mia.call("GET", `/users/${mia.username}/highlights`)).toHaveLength(1);
});

test("on a small phone with large text, every reaction and the highlight's stories are in reach", async ({ visit }) => {
  const [mia, noa] = await pair(`Look ${"https://example.com/".padEnd(120, "a")}`);
  const small = async (person) => {
    const page = await visit(person);
    await page.setViewportSize({ width: 360, height: 640 });
    await page.addInitScript(() => localStorage.setItem("human:access", JSON.stringify({ text: "largest", autoplay: false })));
    return page;
  };
  const inside = async (all) => {
    for (const el of await all.all()) await expect(el).toBeInViewport({ ratio: 1 });
  };
  const n = await small(noa);
  await watch(n, mia);
  await n.getByLabel(`Reply to ${mia.username}`).focus();
  await expect(n.locator(".reaction-row button")).toHaveCount(8);
  await inside(n.locator(".reaction-row button"));
  expect(await caption(n).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const m = await small(mia);
  await m.goto(`/${mia.username}`);
  await m.getByRole("button", { name: "New highlight" }).click();
  const make = m.getByRole("dialog", { name: "New highlight" });
  await make.locator(".archive-grid .arch").click();
  await make.getByRole("button", { name: "Story 1, the cover" }).click();
  await expect(make.getByRole("button", { name: "Take out" })).toBeVisible();
});

test("a watched story counts as seen before the server has heard", async ({ visit }) => {
  const [mia, noa] = await pair("One");
  const page = await visit(noa);
  let send;
  const heard = new Promise((go) => (send = go));
  await page.route("**/stories/*/view", async (route) => {
    await heard;
    return route.continue();
  });
  const told = page.waitForRequest("**/stories/*/view");
  await watch(page, mia);
  await told;
  const loaded = page.waitForResponse(/stories\/feed/);
  await page.keyboard.press("Escape");
  await loaded;
  await page.waitForTimeout(300);
  await expect(page.getByRole("button", { name: `${mia.username}'s story`, exact: true })).toBeVisible();
  const saved = page.waitForResponse("**/stories/*/view");
  send();
  await saved;
});
