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
    window.tracks = tracks;
    window.liveTracks = () => tracks.filter((t) => t.readyState === "live").length;
  });

/** Two people in their chat, with nobody calling yet. */
async function couple(visit) {
  const [mira, noor] = [await signUp("mira"), await signUp("noor")];
  const chat = await mira.call("POST", "/conversations", { usernames: [noor.username] });
  const open = async (person) => {
    const page = await visit(person);
    await countTracks(page);
    await page.goto(`/messages/${chat.id}`);
    await expect(callButton(page)).toBeEnabled();
    return page;
  };
  return { mira, noor, chat, open, hers: await open(mira), his: await open(noor) };
}
const callButton = (page, kind = "Voice") => page.getByRole("button", { name: new RegExp(`^${kind} call`) });
const answer = (page) => page.getByRole("button", { name: "Answer" });
/** A short message at the bottom. (Screen readers get some words a second time, elsewhere.) */
const note = (page, words) => page.locator(".toast", { hasText: words });
const seal = (page) => page.locator(".call-seal");
const connected = (...pages) => Promise.all(pages.map((p) => expect(seal(p)).toBeVisible({ timeout: 20_000 })));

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

/* ---------- Two calls at the same moment ---------- */

test("two people who call each other at once are put through", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  let both;
  const pressed = new Promise((go) => (both = go));
  let n = 0;
  for (const page of [hers, his])
    await page.route("**/conversations/*/calls", async (r) => {
      if (++n === 2) both();
      await pressed;
      await r.continue();
    });
  await Promise.all([hers, his].map((p) => callButton(p).click()));
  await connected(hers, his);
});

test("calling someone whose call is just coming in picks it up", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  // His browser is still asking for the microphone when hers starts to ring.
  await his.evaluate(() => {
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      await new Promise((go) => (window.allow = go));
      return ask(want);
    };
  });
  await callButton(his).click();
  await callButton(hers, "Video").click();
  await expect(hers.getByText("Ringing…")).toBeVisible();
  await his.evaluate(() => window.allow());
  await connected(hers, his);
  // He asked for a voice call, so his camera stays off.
  await expect(his.getByRole("button", { name: "Turn camera on" })).toBeVisible();
});

test("a call that came in while yours couldn't start rings after all", async ({ visit }) => {
  const { noor, hers, his } = await couple(visit);
  const omar = await signUp("omar");
  await noor.call("POST", "/conversations", { usernames: [omar.username] });
  await his.route("**/conversations/*/calls", async (r) => {
    const chat = await omar.call("POST", "/conversations", { usernames: [noor.username] });
    await omar.call("POST", `/conversations/${chat.id}/calls`, { kind: "audio", client_id: "omar" });
    await r.continue();
  });
  await callButton(his).click();
  await expect(his.getByRole("alertdialog", { name: /Voice call from Omar/ })).toBeVisible();
  await expect(hers.getByRole("alertdialog")).toBeHidden();
});

test("only one of two people calling someone at once gets through", async () => {
  const people = await Promise.all(["noor", "ada", "bea", "cleo", "dina"].map((n) => signUp(n)));
  const [noor, ...callers] = people;
  const chats = await Promise.all(callers.map((c) => c.call("POST", "/conversations", { usernames: [noor.username] })));
  const calls = await Promise.allSettled(callers.map((c, i) => c.call("POST", `/conversations/${chats[i].id}/calls`, { kind: "audio", client_id: c.username.replace("_", "-") })));
  expect(calls.filter((c) => c.status === "fulfilled")).toHaveLength(1);
});

/* ---------- Answers and news that get lost or come early ---------- */

test("a call declined right away stops ringing for the caller", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  let declined;
  const done = new Promise((go) => (declined = go));
  // The news that he declined is there before the answer to her own request.
  await hers.route("**/conversations/*/calls", async (r) => {
    const answer = await r.fetch();
    await done;
    await hers.waitForTimeout(500);
    await r.fulfill({ response: answer });
  });
  await callButton(hers).click();
  await his.getByRole("button", { name: "Decline" }).click();
  declined();
  await expect(hers.getByRole("dialog").getByText("Declined")).toBeVisible();
  await expect(hers.getByRole("dialog")).toBeHidden();
});

for (const who of ["caller", "other person"])
  test(`a call connects when the first signals of the ${who} get lost`, async ({ visit }) => {
    const { hers, his } = await couple(visit);
    let lost = 0;
    const page = who === "caller" ? hers : his;
    // The server says they went out, but the live connection was down.
    await page.route("**/calls/*/signal", (r) => (/"sealed"|"description"/.test(r.request().postData()) && ++lost <= 1 ? r.fulfill({ json: { ok: true } }) : r.continue()));
    await callButton(hers).click();
    await answer(his).click();
    await connected(hers, his);
    expect(lost).toBeGreaterThan(1);
  });

test("a call connects when sending fails for a moment", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  for (const page of [hers, his]) {
    let failed = 0;
    await page.route("**/calls/*/signal", (r) => (++failed <= 3 ? r.abort() : r.continue()));
  }
  await callButton(hers).click();
  await answer(his).click();
  await connected(hers, his);
});

test("picking up works when the server's answer to it gets lost", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  let lost = 0;
  await his.route("**/calls/*/accept", async (r) => {
    if (lost++) return r.continue();
    await r.fetch();
    await r.abort();
  });
  await callButton(hers).click();
  await answer(his).click();
  await connected(hers, his);
});

/* ---------- Microphone and camera ---------- */

test("someone who muted while it rang shows as muted", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  await callButton(hers).click();
  await hers.getByRole("button", { name: "Mute" }).click();
  await answer(his).click();
  await connected(hers, his);
  await expect(his.locator(".call-status")).toContainText("muted");
});

test("refusing the microphone doesn't decline the call", async ({ visit }) => {
  const { noor, hers, his, open } = await couple(visit);
  const tablet = await open(noor);
  await his.evaluate(() => {
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    let first = true;
    navigator.mediaDevices.getUserMedia = async (want) => {
      if (first) {
        first = false;
        throw new DOMException("no", "NotAllowedError");
      }
      return ask(want);
    };
  });
  await callButton(hers).click();
  await answer(his).click();
  await expect(note(his, "Allow microphone access to call")).toBeVisible();
  await expect(answer(tablet)).toBeVisible();
  // It still rings here too, for another try once it's allowed.
  await answer(his).click();
  await connected(hers, his);
  await expect(answer(tablet)).toBeHidden();
});

test("a video call can be answered without a camera, and one turned on later", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  await his.evaluate(() => {
    const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (want) => {
      if (want.video && !window.camera) throw new DOMException("none", "NotFoundError");
      return ask(want);
    };
  });
  await callButton(hers, "Video").click();
  await answer(his).click();
  await connected(hers, his);
  await expect(note(his, "Joined without your camera")).toBeVisible();
  const picture = hers.locator("video.call-remote:not(.hidden)");
  await expect(picture).toBeHidden();
  await his.evaluate(() => (window.camera = true));
  await his.getByRole("button", { name: "Turn camera on" }).click();
  await expect.poll(() => picture.evaluate((v) => v.videoWidth)).toBeGreaterThan(0);
  // Off means off: the camera's light goes out, and only the microphone is left.
  await his.getByRole("button", { name: "Turn camera off" }).click();
  await expect(picture).toBeHidden();
  await expect.poll(() => his.evaluate(() => window.liveTracks())).toBe(1);
});

/** What a browser does when the microphone in use is pulled out. */
const unplug = (page) =>
  page.evaluate(() => {
    const [mic] = window.tracks.filter((t) => t.kind === "audio" && t.readyState === "live");
    mic.stop();
    mic.dispatchEvent(new Event("ended"));
  });

test("a call goes on with another microphone when one is unplugged", async ({ visit }) => {
  const { hers, his } = await couple(visit);
  await callButton(hers).click();
  await answer(his).click();
  await connected(hers, his);
  await unplug(his);
  await expect.poll(() => his.evaluate(() => window.liveTracks())).toBe(1);
  // And it's muted when there's no other one, instead of looking as if it works.
  await his.evaluate(() => (navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("none", "NotFoundError"))));
  await unplug(his);
  await expect(note(his, "Your microphone stopped working")).toBeVisible();
  await expect(his.getByRole("button", { name: "Unmute" })).toBeVisible();
  await expect(hers.locator(".call-status")).toContainText("muted");
});

test("a group call goes on with another microphone too", async ({ visit }) => {
  const [mira, noor, omar] = [await signUp("mira"), await signUp("noor"), await signUp("omar")];
  const chat = await mira.call("POST", "/conversations", { usernames: [noor.username, omar.username], title: "Friends" });
  const [hers, his] = [await visit(mira), await visit(noor)];
  await countTracks(his);
  for (const page of [hers, his]) await page.goto(`/messages/${chat.id}`);
  await hers.getByRole("button", { name: /^Voice call/ }).click();
  await hers.getByRole("button", { name: "Call", exact: true }).click();
  await his.getByRole("button", { name: "Join", exact: true }).first().click();
  await expect(his.locator(".group-call-seal")).toBeVisible({ timeout: 20_000 });
  await unplug(his);
  await expect.poll(() => his.evaluate(() => window.liveTracks())).toBe(1);
  await his.evaluate(() => (navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("none", "NotFoundError"))));
  await unplug(his);
  await expect(note(his, "Your microphone stopped working")).toBeVisible();
  await expect(hers.locator(`.call-tile[data-user="${noor.username}"]`).getByLabel("Muted")).toBeVisible();
});
