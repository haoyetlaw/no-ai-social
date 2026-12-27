import { admin, expect, nav, signUp, test } from "./support.js";

// Only Chrome can pretend to have a microphone (playwright.config.js).
test.skip(({ browserName }) => browserName !== "chromium");

/** Counts the microphone and camera tracks a page still holds. */
const countTracks = (page) =>
  page.addInitScript(() => {
    const tracks = [];
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      const stream = await ask(want);
      tracks.push(...stream.getTracks());
      return stream;
    };
    window.liveTracks = () => tracks.filter((t) => t.readyState === "live").length;
  });

/** Two people in a voice call. The first one's window is small, so the rest of the page can be used. */
async function talking(visit) {
  const [mira, noor] = [await signUp("mira"), await signUp("noor")];
  const chat = await mira.call("POST", "/conversations", { usernames: [noor.username] });
  const [hers, his] = [await visit(mira), await visit(noor)];
  await countTracks(hers);
  await his.goto("/messages");
  await hers.goto(`/messages/${chat.id}`);
  await hers.getByRole("button", { name: /^Voice call/ }).click();
  await his.getByRole("button", { name: "Answer" }).click();
  await expect(his.getByRole("button", { name: "End call" })).toBeVisible();
  await hers.getByRole("button", { name: "Shrink" }).click();
  await expect.poll(() => hers.evaluate(() => window.liveTracks())).toBe(1);
  return { mira, hers, his };
}

test("logging out during a call hangs up and lets go of the microphone", async ({ visit }) => {
  const { hers, his } = await talking(visit);
  await nav(hers, "Settings");
  await hers.getByRole("button", { name: "Log out" }).click();
  await expect(his.getByRole("button", { name: "End call" })).toBeHidden();
  await expect.poll(() => hers.evaluate(() => window.liveTracks())).toBe(0);
});

test("a session that ends elsewhere lets go of the microphone too", async ({ visit }) => {
  const { mira, hers } = await talking(visit);
  // The app hears of it over its live connection and signs out by itself.
  await mira.call("POST", "/auth/logout-all");
  await expect.poll(() => hers.evaluate(() => window.liveTracks())).toBe(0);
});

test("someone suspended during a group call is out of it at once, and told so", async ({ visit }) => {
  const [mira, noor, omar] = [await signUp("mira"), await signUp("noor"), await signUp("omar")];
  const chat = await mira.call("POST", "/conversations", { usernames: [noor.username, omar.username], title: "Friends" });
  const [hers, his] = [await visit(mira), await visit(noor)];
  await countTracks(his);
  for (const page of [hers, his]) await page.goto(`/messages/${chat.id}`);
  await hers.getByRole("button", { name: /^Voice call/ }).click();
  await hers.getByRole("button", { name: "Call", exact: true }).click();
  await his.getByRole("button", { name: "Join", exact: true }).first().click();
  await expect.poll(() => his.evaluate(() => window.liveTracks())).toBe(1);

  const { id } = await noor.call("GET", "/me");
  await (await admin()).call("POST", `/admin/users/${id}/decide`, { action: "suspend", days: 3, reason: "spam" });
  await expect(his.getByRole("dialog").getByText("You can't be in calls right now")).toBeVisible();
  await expect.poll(() => his.evaluate(() => window.liveTracks())).toBe(0);
  const { call } = await mira.call("GET", `/conversations/${chat.id}/group-call`);
  expect(call.people.map((p) => p.user.username)).toEqual([mira.username]);
});
