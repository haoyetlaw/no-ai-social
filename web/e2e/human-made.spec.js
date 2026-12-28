import { readFileSync } from "node:fs";
import { CLIP, PHOTO, admin, expect, signUp, test } from "./support.js";

const SOURCE = "http://cv.iptc.org/newscodes/digitalsourcetype/";

/** The test photo with a label in it, as AI tools write them: XMP, right after the start. */
function labelled(kind, name, photo = readFileSync(PHOTO)) {
  const words = Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/">${SOURCE}${kind}</x:xmpmeta>`);
  const head = Buffer.from([0xff, 0xe1, (words.length + 2) >> 8, (words.length + 2) & 255]);
  return { name, mimeType: "image/jpeg", buffer: Buffer.concat([photo.subarray(0, 2), head, words, photo.subarray(2)]) };
}

const pick = async (page, file) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create" }).first().click();
  await page.getByRole("dialog").locator("input[type=file]").first().setInputFiles(file);
};

const about = async (page) => {
  await page.getByRole("button", { name: "More options" }).first().click();
  await page.getByRole("menuitem", { name: "What we know about this post" }).click();
  return page.getByRole("dialog", { name: "What we know about this post" });
};

test("a photo that says AI made it is refused, and one edited with AI shows that", async ({ visit }) => {
  const ada = await signUp("ada");
  const page = await visit(ada);
  await pick(page, labelled("trainedAlgorithmicMedia", "made.jpg"));
  await expect(page.getByRole("alert")).toContainText("This file says AI made it");
  await expect(page.getByRole("button", { name: "Share", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Remove", exact: true }).click();

  await page.getByRole("dialog").locator("input[type=file]").first().setInputFiles(labelled("compositeWithTrainedAlgorithmicMedia", "touched.jpg"));
  await expect(page.getByText("this will show as Edited with AI")).toBeVisible();
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.waitForURL(/\/p\//);
  await page.getByRole("button", { name: "Edited with AI" }).click();
  await expect(page.getByRole("dialog")).toContainText("The file itself says an AI tool changed part of it");
});

test("the label is read before a photo is made smaller", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await page.goto("/");
  const big = Buffer.from(await page.evaluate(async () => {
    const c = Object.assign(document.createElement("canvas"), { width: 3000, height: 2000 });
    c.getContext("2d").fillRect(0, 0, 3000, 2000);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }));
  let sent = "";
  page.on("request", (r) => {
    if (r.url().endsWith("/api/media")) sent = r.postDataBuffer()?.toString("latin1") || "";
  });
  await pick(page, labelled("trainedAlgorithmicMedia", "big.jpg", big));
  await expect(page.getByRole("alert")).toContainText("This file says AI made it");
  // Chrome shows what was sent: the smaller copy, without the label in it.
  if (sent) expect(sent).not.toContain("trainedAlgorithmicMedia");
});

test("a profile photo that says AI made it can't be saved", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await page.goto("/settings?s=profile");
  const choose = (file) => page.locator("#set-photo input[type=file]").setInputFiles(file);
  const editor = page.getByRole("dialog", { name: "Edit photo" });
  await choose(labelled("trainedAlgorithmicMedia", "me.jpg"));
  await expect(editor.getByRole("alert")).toContainText("This file says AI made it");
  await expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();
  await editor.getByRole("button", { name: "Cancel" }).click();
  await choose(PHOTO);
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Photo updated")).toBeVisible();
});

test("a video's cover can't be AI-made, and one edited with AI marks the video", async ({ visit }) => {
  const page = await visit(await signUp("ada"));
  await pick(page, CLIP);
  await page.getByRole("dialog").getByRole("button", { name: "Video", exact: true }).click();
  await page.getByRole("button", { name: "Change", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit video" });
  await editor.getByRole("radio", { name: /Your own picture/ }).click();
  const choose = (file) => editor.locator("input[type=file]").setInputFiles(file);
  await choose(labelled("trainedAlgorithmicMedia", "made.jpg"));
  await expect(editor.getByRole("alert")).toContainText("This file says AI made it");
  await choose(labelled("compositeWithTrainedAlgorithmicMedia", "touched.jpg"));
  await page.getByRole("button", { name: "Use as cover" }).click();
  await expect(editor.getByRole("alert")).toHaveCount(0);
  await editor.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("this will show as Edited with AI")).toBeVisible();
});

test("someone whose post is disputed hears about it, explains it, and hears the outcome", async ({ visit }) => {
  const [ada, boss] = [await signUp("ada"), await admin()];
  const post = await ada.words("I wrote this on the bus this morning");
  for (const name of ["eve", "fay", "gus"]) {
    const m = await signUp(name);
    const { id } = await m.call("GET", "/me");
    await boss.call("POST", `/admin/users/${id}/vouched`);
    await m.call("POST", `/posts/${post.id}/ai-flag`, { reason: "text" });
  }
  const page = await visit(ada);
  await page.goto("/activity");
  await page.getByRole("link", { name: /Members think a post of yours may be AI-made/ }).click();
  await page.getByRole("button", { name: "Explain how you made it" }).click();
  await page.getByLabel("How you made it").fill("On my phone, in the notes app");
  await page.getByRole("button", { name: "Post answer" }).click();
  await expect(page.getByText("On my phone, in the notes app")).toBeVisible();

  const m = await visit(boss);
  await m.goto("/admin?tab=ai");
  const row = m.locator(".dispute", { hasText: "I wrote this on the bus" }).filter({ hasText: ada.username });
  await expect(row).toContainText("Not typed in the app");
  await row.getByRole("button", { name: "No sign of AI: keep" }).click();
  await expect(row).toHaveCount(0);

  await page.goto("/activity");
  await page.getByRole("link", { name: /A moderator checked your post and found no sign of AI/ }).click();
  await expect(page.getByText("Checked by a moderator: no sign of AI")).toBeVisible();
  await expect((await about(page)).getByText("They can be wrong")).toBeVisible();
});

test("a post without marks says that this means nothing", async ({ visit }) => {
  const ada = await signUp("ada");
  const post = await ada.words("Just words");
  const page = await visit(ada);
  await page.goto(`/p/${post.id}`);
  const sheet = await about(page);
  await expect(sheet).toContainText("that doesn't mean AI made it");
  await sheet.getByRole("link", { name: "How this works" }).click();
  await expect(page.getByRole("heading", { name: "How do I know a post was made by a person?" })).toBeVisible();
});

test("saying you're human shows on your profile as your own word, not beside your name", async ({ visit }) => {
  const ada = await signUp("ada");
  const page = await visit(ada);
  await page.goto("/settings?s=badges");
  await page.getByRole("button", { name: "I'm human" }).click();
  await expect(page.getByText("Your profile says you're human").first()).toBeVisible();
  await page.goto(`/${ada.username}`);
  await expect(page.locator(".badge-pills")).toContainText("Says they're human");
  await expect(page.locator("h1 .human-badge")).toHaveCount(0);
});
