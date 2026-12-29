import { readFileSync } from "node:fs";
import { CLIP, admin, call, expect, signUp, test } from "./support.js";

const upload = (who, path, type) => {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(path)], { type }), path.split("/").pop());
  return call("POST", "/media", form, who.token);
};
const report = (who, target_type, target_id) => who.call("POST", "/reports", { target_type, target_id, reason: "harassment" });
const reports = async (visit) => {
  const page = await visit(await admin());
  await page.goto("/admin?tab=reports");
  return page;
};

test("a series can be reported from its page, removed, and put back with Undo", async ({ visit }) => {
  const [ada, bob] = [await signUp("ada"), await signUp("bob")];
  const series = await ada.call("POST", "/series", { title: `Mean videos ${ada.username}` });
  const clip = await upload(ada, CLIP, "video/mp4");
  await ada.call("POST", "/posts", { kind: "video", title: "Part one", caption: "", media_ids: [clip.id], series_id: series.id });

  const b = await visit(bob);
  await b.goto(`/series/${series.id}`);
  await b.locator("header").getByRole("button", { name: "More options" }).click();
  await b.getByRole("menuitem", { name: "Report" }).click();
  await b.getByLabel("Bullying or harassment").check();
  await b.getByRole("button", { name: "Submit report" }).click();
  await expect(b.getByText("Thanks for letting us know")).toBeVisible();

  const m = await reports(visit);
  const card = m.locator(".report", { hasText: series.title });
  await expect(card).toContainText("Series by");
  await expect(card.getByRole("link", { name: "Open series" })).toBeVisible();
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(card).toHaveCount(0);
  await b.reload();
  await expect(b.getByText("This series isn't here")).toBeVisible();
  await m.getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  await b.reload();
  await expect(b.getByRole("heading", { name: series.title })).toBeVisible();

  // Later, from the ones that were acted on.
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(card).toHaveCount(0);
  await m.getByRole("button", { name: "Actioned" }).click();
  await card.getByRole("button", { name: "Undo" }).click();
  await expect(card).toHaveCount(0);
  await m.getByRole("button", { name: "Open", exact: true }).click();
  await expect(card).toBeVisible();
});

test("a report shows what a private account changed, and all of what it posted", async ({ visit }) => {
  const [ada, bob] = [await signUp("ada"), await signUp("bob")];
  const post = await ada.words(`You are all fools ${ada.username}`);
  const clip = await upload(ada, CLIP, "video/mp4");
  const story = await ada.call("POST", "/stories", { media_id: clip.id, alt: `Fools again ${ada.username}`, close_friends: true });
  await report(bob, "post", post.id);
  await report(bob, "story", story.id);
  await ada.call("PATCH", `/posts/${post.id}`, { caption: "Have a lovely day" });
  await ada.call("PATCH", "/me", { is_private: true });

  const m = await reports(visit);
  const words = m.locator(".report", { hasText: "You are all fools" }).filter({ hasText: ada.username });
  await expect(words).toContainText("Have a lovely day");
  await expect(words).toContainText("Before it was changed:");
  // Its page wouldn't open for them.
  await expect(words.getByRole("link", { name: "Open post" })).toHaveCount(0);
  const video = m.locator(".report", { hasText: `Fools again ${ada.username}` });
  await expect(video).toContainText("Close friends only");
  await video.locator("video").evaluate((v) => { v.muted = true; return v.play(); });
  await expect.poll(() => video.locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0);
});
