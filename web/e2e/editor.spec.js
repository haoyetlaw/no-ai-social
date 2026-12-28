import { CLIP, expect, PHOTO, signUp, test } from "./support.js";

/** Opens the composer with these files in it. */
async function make(page, kind, files) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  if (kind) await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: kind }).click();
  const chooser = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Select from your device" }).click();
  await (await chooser).setFiles(files);
  return box;
}
const share = (box) => box.locator(".cr-head").getByRole("button", { name: "Share", exact: true });
/** The media of the post on this page, from the API. */
const posted = async (person, page) => (await person.call("GET", `/posts/${page.url().split("/p/")[1]}`)).media;

test("write on a photo, move the words, and undo", async ({ visit }) => {
  const page = await visit(await signUp("tia"));
  const box = await make(page, null, PHOTO);
  await box.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit photo" });
  const undo = editor.getByRole("button", { name: "Undo" });
  await expect(undo).toBeDisabled();
  await editor.getByRole("tab", { name: "Text" }).click();
  await editor.getByRole("button", { name: "Add text" }).click();
  await editor.getByLabel("Your text").fill("Low tide");
  const words = editor.getByRole("button", { name: /^Text: Low tide/ });
  const top = async () => Math.round((await words.boundingBox()).y);
  const before = await top();
  await page.waitForTimeout(500); // typing is one step, moving the next
  await words.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowUp");
  await expect.poll(top).toBeLessThan(before - 10);
  await page.waitForTimeout(500);
  await undo.click();
  await expect.poll(top).toBe(before);
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(box.getByRole("button", { name: "Edited" })).toBeVisible();
  await share(box).click();
  await expect(page).toHaveURL(/\/p\//);
});

test("one look for a whole carousel, in the order they choose", async ({ visit }) => {
  const kit = await signUp("kit");
  const page = await visit(kit);
  const box = await make(page, null, [PHOTO, PHOTO]);
  await box.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit photo" });
  await editor.getByRole("button", { name: "9:16" }).click();
  await editor.getByLabel(/on all photos/).check();
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(box.locator(".cr-thumb-edited")).toHaveCount(2);
  await share(box).click();
  await expect(page).toHaveURL(/\/p\//);
  const media = await posted(kit, page);
  expect(media).toHaveLength(2);
  for (const m of media) expect(m.width / m.height).toBeCloseTo(9 / 16, 1);
});

test("turn a video, silence it, write on it, and share before it's ready", async ({ visit }) => {
  const mo = await signUp("mo");
  const page = await visit(mo);
  const box = await make(page, "Short", CLIP);
  await box.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit video" });
  await editor.getByLabel("Leave the sound out").check();
  // The timeline shows the video: Safari used to draw it black.
  const strip = editor.locator(".ve-strip img");
  await expect(strip).toHaveCount(10);
  const bright = await strip.nth(4).evaluate((img) => {
    const c = document.createElement("canvas");
    c.width = c.height = 8;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, 8, 8);
    return Math.max(...ctx.getImageData(0, 0, 8, 8).data.filter((_, i) => i % 4 < 3));
  });
  expect(bright).toBeGreaterThan(30);
  const shape = () => editor.locator(".ve-frame").evaluate((el) => el.clientWidth / el.clientHeight);
  const was = await shape();
  await editor.getByRole("tab", { name: "Crop" }).click();
  await editor.getByRole("button", { name: "Rotate" }).click();
  await expect.poll(shape).toBeCloseTo(1 / was, 1);
  await editor.getByRole("tab", { name: "Text" }).click();
  await editor.getByRole("button", { name: "Add text" }).click();
  await editor.getByLabel("Your text").fill("Day one");
  await editor.getByRole("tab", { name: "Cover" }).click();
  // A tap on the timeline picks the cover.
  await editor.locator(".ve-track").click();
  await expect(editor.getByRole("radio", { name: /Pick a frame/ })).toBeChecked();
  // The edit is still being applied when Share is tapped.
  let edit = null;
  await page.route(/\/api\/media\/[^/]+\/edit/, async (route) => {
    edit = route.request().postDataJSON();
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await editor.getByRole("button", { name: "Done" }).click();
  await share(box).click();
  await expect(box.getByText("It goes out by itself")).toBeVisible();
  await box.getByRole("button", { name: "Not yet" }).click();
  await expect(box.getByText("It goes out by itself")).toHaveCount(0);
  await share(box).click();
  await expect(page).toHaveURL(/\/p\//, { timeout: 30_000 });
  expect(edit).toMatchObject({ turn: 270, mute: true });
  expect(edit.overlay.length).toBeGreaterThan(100);
  const [m] = await posted(mo, page);
  expect(m.width / m.height).toBeCloseTo(1 / was, 1);
});
