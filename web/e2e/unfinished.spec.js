import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIP, expect, PHOTO, signUp, test } from "./support.js";

const MB = 1024 * 1024;

/** A real video that is as big as we like: players skip an mp4's "free" box. */
function bigClip(size) {
  const path = join(mkdtempSync(join(tmpdir(), "clip-")), "long day.mp4");
  const box = Buffer.alloc(size);
  box.writeUInt32BE(size, 0);
  box.write("free", 4);
  writeFileSync(path, Buffer.concat([readFileSync(CLIP), box]));
  return path;
}

async function startPost(page, kind, path) {
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const box = page.getByRole("dialog", { name: "Create" });
  if (kind) await box.getByRole("navigation", { name: "What to create" }).getByRole("button", { name: kind }).click();
  const chooser = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Select from your device" }).click();
  await (await chooser).setFiles(path);
  return box;
}

/** Counts the pieces of an upload that reach the server, and can cut the connection from one on. */
async function watchPieces(page) {
  const seen = { sent: [], cutFrom: Infinity };
  await page.route(/\/api\/uploads\/[^/]+\/\d+$/, async (route) => {
    const n = Number(route.request().url().split("/").at(-1));
    if (n >= seen.cutFrom) return route.abort("connectionreset");
    seen.sent.push(n);
    return route.continue();
  });
  return seen;
}

test("a big upload goes on where it stopped when the connection comes back", async ({ visit }) => {
  const page = await visit(await signUp("rosa"));
  await page.goto("/");
  const pieces = await watchPieces(page);
  pieces.cutFrom = 1;
  const box = await startPost(page, "Video", bigClip(20 * MB));
  await expect(box.getByText("Waiting for a connection")).toBeVisible();
  pieces.cutFrom = Infinity;
  await box.getByPlaceholder("Add a title that describes your video").fill("A long day");
  await box.getByRole("button", { name: "Publish" }).click({ timeout: 40_000 });
  await expect(page.getByRole("heading", { name: "A long day", level: 1 })).toBeVisible();
  expect(pieces.sent, "each piece is sent once").toEqual([0, 1, 2]);
});

test("a post whose app closed halfway is there again, and only the rest is sent", async ({ visit }) => {
  const page = await visit(await signUp("nina"));
  await page.goto("/");
  const pieces = await watchPieces(page);
  pieces.cutFrom = 2;
  const box = await startPost(page, "Video", bigClip(20 * MB));
  await box.getByPlaceholder("Add a title that describes your video").fill("Half a film");
  await expect(box.getByText("Waiting for a connection")).toBeVisible();
  await page.waitForTimeout(1000);

  // The page goes away without a goodbye, as when the phone closes the app.
  const phone = page.context();
  await page.close({ runBeforeUnload: false });
  const again = await phone.newPage();
  const rest = await watchPieces(again);
  await again.goto("/");
  await again.getByRole("status").filter({ hasText: "unfinished post with a video" }).getByRole("button", { name: "Carry on" }).click();
  const back = again.getByRole("dialog", { name: "Create" });
  await expect(back.getByPlaceholder("Add a title that describes your video")).toHaveValue("Half a film");
  await back.getByRole("button", { name: "Publish" }).click({ timeout: 40_000 });
  await expect(again.getByRole("heading", { name: "Half a film", level: 1 })).toBeVisible();
  expect(rest.sent).toEqual([2]);
  await again.goto("/");
  await expect(again.getByRole("button", { name: "Add to your story" })).toBeVisible();
  await expect(again.getByText("You have an unfinished post")).toHaveCount(0);
});

test("an unfinished post can be thrown away, and logging out does too", async ({ visit }) => {
  const page = await visit(await signUp("omar"));
  await page.goto("/");
  const notice = page.getByText("You have an unfinished post with a photo");
  const half = async () => {
    const box = await startPost(page, null, PHOTO);
    await box.getByPlaceholder(/Write a caption/).fill("Half a thought");
    await expect(box.getByRole("button", { name: "Share", exact: true })).toBeEnabled();
    await page.waitForTimeout(1000);
    await page.reload();
    await expect(notice).toBeVisible();
  };
  await half();
  await page.getByRole("button", { name: "Discard the unfinished post" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
  await expect(notice).toHaveCount(0);
  await half();
  const kept = () =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          const r = indexedDB.open("human-unfinished");
          r.onsuccess = () => {
            const q = r.result.transaction("kept").objectStore("kept").count();
            q.onsuccess = () => resolve(q.result);
          };
        })
    );
  expect(await kept()).toBeGreaterThan(0);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await expect.poll(kept).toBe(0);
});
