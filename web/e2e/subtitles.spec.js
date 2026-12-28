import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { CLIP, expect, signUp, test } from "./support.js";

/** Puts a video up through the API. */
async function video(person, body) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(CLIP)], { type: "video/mp4" }), "clip.mp4");
  let media = await person.call("POST", "/media", form);
  await expect.poll(async () => (media = await person.call("GET", `/media/${media.id}`)).status ?? "ready", { timeout: 60_000 }).not.toBe("processing");
  return person.call("POST", "/posts", { caption: "", media_ids: [media.id], ...body });
}
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.isBuffer(text) ? text : Buffer.from(text) });

test("type subtitles for a short while posting it", async ({ visit }) => {
  const page = await visit(await signUp("cleo"));
  await page.goto("/");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: "Short" }).click();
  await box.locator('input[type="file"]').first().setInputFiles(CLIP);
  await box.getByRole("button", { name: /^Subtitles/ }).click();
  await box.getByRole("button", { name: "Add subtitles" }).click();

  const editor = page.getByRole("dialog", { name: "Subtitles" });
  await editor.getByRole("button", { name: "Add a line here" }).click();
  // The new line has the keyboard. Enter goes on to the next one.
  await page.keyboard.type("Hello & <welcome>");
  await expect(editor.getByLabel("Line 1", { exact: true })).toHaveValue("Hello & <welcome>");
  await editor.getByLabel("Line 1 ends").fill("0:01");
  await editor.getByLabel("Line 1", { exact: true }).press("Enter");
  await expect(editor.getByLabel("Line 2", { exact: true })).toBeFocused();
  await expect(editor.getByLabel("Line 2 starts")).toHaveValue("0:01.0");
  await page.keyboard.type("[laughter]");
  await expect(editor.getByLabel("Line 2", { exact: true })).toHaveValue("[laughter]");
  const { violations } = await new AxeBuilder({ page }).include(".modal").analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(box.getByText("2 lines")).toBeVisible();

  // They're part of the unfinished post that's there again when the app closes halfway.
  await page.waitForTimeout(1000); // it's kept a moment after the last change
  await page.reload();
  await page.getByRole("button", { name: "Carry on" }).click();
  await box.getByRole("button", { name: /^Subtitles added/ }).click();
  await expect(box.getByText("2 lines")).toBeVisible();

  await box.locator(".cr-head").getByRole("button", { name: "Share", exact: true }).click();
  await expect(page).toHaveURL(/\/p\//, { timeout: 60_000 });
  const clip = page.locator("video").first();
  await clip.evaluate((v) => { v.pause(); v.currentTime = 0.4; });
  await expect(page.locator(".subs")).toHaveText("Hello & <welcome>");
  await clip.evaluate((v) => { v.pause(); v.currentTime = 1.3; });
  await expect(page.locator(".subs")).toHaveText("[laughter]");

  // Off means off everywhere, also after coming back.
  await page.getByRole("button", { name: "Subtitles" }).first().click();
  await expect(page.locator(".subs")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Subtitles" }).first()).toHaveAttribute("aria-pressed", "false");
});

test("bring a subtitle file to a video that's already up, and take it away", async ({ visit }) => {
  const dana = await signUp("dana");
  const post = await video(dana, { kind: "video", title: "Fixing a chair" });
  const page = await visit(dana);
  await page.goto(`/p/${post.id}`);
  const player = page.getByTestId("video-player");
  await expect(player).toBeVisible();
  const cc = player.getByRole("button", { name: /^Subtitles/ });
  await expect(cc).toHaveCount(0);

  const edit = async () => {
    await page.getByRole("button", { name: "More options" }).first().click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await page.getByRole("dialog", { name: "Edit post" }).locator("summary", { hasText: "Subtitles" }).click();
    await page.getByRole("button", { name: /subtitles$/ }).click();
    return page.getByRole("dialog", { name: "Subtitles", exact: true });
  };
  let editor = await edit();
  const upload = editor.locator('input[type="file"]');
  await editor.locator("video").evaluate((v) => v.readyState || new Promise((ok) => v.addEventListener("loadedmetadata", ok, { once: true })));
  await upload.setInputFiles(file("notes.txt", "just some notes"));
  await expect(editor.getByRole("alert")).toContainText("No subtitles were found");
  // A comma for the fraction, styling, Windows line ends, an accent from an old program, and one line too late.
  const srt = "1\r\n00:00:00,000 --> 00:00:00,900\r\n<i>Caf\u00e9 noise</i>\r\n\r\n2\r\n00:00:01,000 --> 00:00:02,000\r\nFirst the glue\r\n\r\n3\r\n00:05:00,000 --> 00:05:02,000\r\nToo late\r\n";
  await upload.setInputFiles(file("chair.srt", Buffer.from(srt, "latin1")));
  await expect(editor.getByLabel("Line 1", { exact: true })).toHaveValue("Caf\u00e9 noise");
  await expect(editor.getByLabel("Line 3", { exact: true })).toHaveCount(0);
  await expect(editor.getByRole("alert")).toContainText("1 line after the end");
  await editor.getByRole("button", { name: "Done" }).click();
  await page.getByRole("dialog", { name: "Edit post" }).getByRole("button", { name: "Save", exact: true }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The video ended meanwhile. It didn't go on to the next one while the post was being edited.
  await expect(page).toHaveURL(`/p/${post.id}`);
  await player.locator("video.vp-video").evaluate((v) => v.pause());
  await page.keyboard.press("7"); // 70% in
  await expect(player.locator(".subs")).toHaveText("First the glue");
  await page.keyboard.press("c");
  await expect(player.locator(".subs")).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(player.locator(".subs")).toHaveText("First the glue");

  editor = await edit();
  await editor.getByRole("button", { name: "Remove all" }).click();
  await editor.getByRole("button", { name: "Done" }).click();
  await page.getByRole("dialog", { name: "Edit post" }).getByRole("button", { name: "Save", exact: true }).click();
  await expect(player.locator(".subs")).toHaveCount(0);
  await expect(cc).toHaveCount(0);
});

test("going back in a video just as it ends doesn't go on to the next one", async ({ visit }) => {
  const dana = await signUp("dana");
  await video(dana, { kind: "video", title: "Fixing a table" });
  const post = await video(dana, { kind: "video", title: "Fixing a chair" });
  const page = await visit(dana);
  await page.goto(`/p/${post.id}`);
  const player = page.getByTestId("video-player");
  const el = player.locator("video.vp-video");
  // It starts by itself. Stop it on the way.
  await el.evaluate((v) => new Promise((ok) => {
    const stop = () => (v.currentTime > 0 ? ok(v.pause()) : requestAnimationFrame(stop));
    stop();
  }));
  await page.keyboard.press("5");
  await expect(page.getByText("Up next", { exact: true }).first()).toBeVisible(); // the list beside it
  // A busy phone says it ended only now.
  await el.evaluate((v) => v.dispatchEvent(new Event("ended")));
  await page.waitForTimeout(300);
  expect(await player.locator(".vp-end").count()).toBe(0);
});
