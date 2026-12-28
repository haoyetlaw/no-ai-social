/**
 * What the Android app does for the page while it isn't on screen: ringing, keeping calls and
 * uploads going, staying connected without Firebase, and taking what other apps share.
 * The other half is android/app/src/main/java/app/human/social/HumanPhonePlugin.java.
 *
 * Older installed apps don't have it. Everything here then quietly does nothing, and
 * components/UpdateNotice.jsx offers the update.
 */
import { useSyncExternalStore } from "react";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { api } from "./api";
import { postPath } from "./links";
import { TEXT } from "./notifications";
import { tr } from "./tr";

/** In the Android app, and new enough to have this. */
const onPhone = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("HumanPhone");
const Phone = registerPlugin("HumanPhone");
const quietly = (p) => p.catch(() => null);

/* ---------- calls ---------- */

/** Rings the phone. Resolves to false when it can't, so the page keeps making its own sound. */
export const ringPhone = async (call) => !!(onPhone && (await quietly(Phone.ring(call)))?.shown);
export const stopPhoneRing = (id) => onPhone && quietly(Phone.stopRing({ id }));

/** Keeps a call's microphone on when the app leaves the screen. Resolves to false when it couldn't. */
export const keepCallGoing = async (call) => onPhone && (await Phone.callStarted(call).then(() => true, () => false));
export const callIsOver = () => onPhone && quietly(Phone.callEnded());

/**
 * Buttons outside the page, `on({ action, id, conversation, group, video })` with "answer",
 * "decline" or "hangup"; and `open(path)` for a notification that was tapped.
 */
export function onPhoneButtons({ on, open }) {
  if (!onPhone) return () => {};
  const subs = [Phone.addListener("callAction", on), Phone.addListener("open", ({ path }) => open(path))];
  return () => subs.forEach((s) => s.then((l) => l.remove()).catch(() => {}));
}

/**
 * Lets the person choose where a call is heard, until `stop()`. onChange gets { now, outputs }:
 * "speaker", "earpiece", "wired" or "bluetooth". Nothing happens where the phone can't do it.
 */
export function callSound({ video, onChange }) {
  if (!onPhone) return { use() {}, stop() {} };
  const heard = Phone.addListener("sound", onChange);
  const tell = (p) => p.then((s) => s?.outputs && onChange(s));
  tell(quietly(Phone.soundStart({ video })));
  return {
    use: (to) => tell(quietly(Phone.soundUse({ to }))),
    stop() {
      heard.then((l) => l.remove()).catch(() => {});
      quietly(Phone.soundStop());
    },
  };
}

/* ---------- uploads ---------- */

const uploads = new Map(); // id -> share of the file that's sent, 0 to 1
let shown = 0;
let failed = 0;
/** Small files are gone before anyone could leave the app. */
const WORTH_KEEPING = 1024 * 1024;

const title = () => (uploads.size === 1 ? tr("Uploading to Human") : tr("Uploading {n} files to Human", { n: uploads.size }));

/**
 * Keeps an upload going when the app leaves the screen, with its progress in a notification.
 * Returns { progress(0..1), done(error) }.
 */
export function keepUploading(file) {
  if (!onPhone || file.size < WORTH_KEEPING) return { progress() {}, done() {} };
  const id = {};
  uploads.set(id, 0);
  if (uploads.size === 1) {
    failed = 0;
    quietly(Phone.uploadStarted({ title: title() }));
  }
  return {
    progress(p) {
      if (!uploads.has(id)) return;
      uploads.set(id, p);
      if (Date.now() - shown < 1000) return;
      shown = Date.now();
      const all = [...uploads.values()];
      quietly(Phone.uploadProgress({ title: title(), percent: Math.round((100 * all.reduce((a, b) => a + b, 0)) / all.length) }));
    },
    done(error) {
      if (!uploads.delete(id)) return;
      if (error && error.name !== "AbortError") failed++;
      if (uploads.size) return;
      const cancelled = error?.name === "AbortError" && !failed;
      quietly(
        Phone.uploadEnded(
          cancelled ? {} : failed ? { title: tr("An upload didn't finish"), text: tr("Open Human to try again") } : { title: tr("Upload finished"), text: tr("Open Human to carry on") }
        )
      );
    },
  };
}

/* ---------- staying connected without Firebase ---------- */

const STANDBY = "human.standby";

export const standbyOn = () => onPhone && localStorage.getItem(STANDBY) === "1";

/** What Android allows: { notifications, fullScreen, battery }, or null in an app too old to say. */
export const phoneAllows = () => (onPhone ? quietly(Phone.allowed()) : Promise.resolve(null));
export const askBattery = () => quietly(Phone.askBattery());
export const askFullScreen = () => quietly(Phone.askFullScreen());

/** Starts or stops staying connected. Android only lets it start while the app is on screen. */
export async function setStandby(on) {
  if (on) {
    const { createChannels, askToNotify } = await import("./native");
    if (!(await askToNotify())) throw new Error(tr("Allow notifications for Human in your phone's settings first"));
    await createChannels();
  }
  await Phone.standby({ on });
  if (on) localStorage.setItem(STANDBY, "1");
  else localStorage.removeItem(STANDBY);
}

/** Signed in and on screen: go on staying connected, if that's wanted. Signed out: stop. */
export const syncStandby = (signedIn) => onPhone && quietly(Phone.standby({ on: signedIn && standbyOn() }));

/** Turns something that arrived over the live connection into a notification, while nobody's looking. */
export async function notifyFromLive(ev, me) {
  if (!standbyOn() || !document.hidden) return;
  if (ev.type === "notification" && ev.push) {
    const who = ev.actor?.username ? `@${ev.actor.username}` : tr("Someone");
    const url = ev.post_id ? postPath(ev.post_id, ev.comment_id) : ev.kind?.startsWith("support_") ? "/support" : ev.kind?.startsWith("follow") && ev.actor?.username ? `/${ev.actor.username}` : "/activity";
    return quietly(Phone.showNotification({ channel: "activity", tag: `activity-${ev.kind}`, title: "Human", body: `${who} ${(TEXT[ev.kind] || tr("has something new for you.")).replace(/:$/, ".")}`, url }));
  }
  const m = ev.type === "message" && ev.message;
  if (!m || m.kind === "call" || !m.sender || m.sender.id === me.id) return;
  const chat = (await api("/conversations").catch(() => [])).find((c) => c.id === ev.conversation_id);
  // Reading it elsewhere, or coming back to the app, makes the notification pointless.
  if (!chat || chat.muted || !chat.unread_count || !document.hidden) return;
  const who = `@${m.sender.username}`;
  return quietly(
    Phone.showNotification({
      channel: "messages",
      tag: `chat-${chat.id}`,
      title: chat.is_group ? chat.title || tr("Group chat") : who,
      body: chat.is_group ? tr("{who} sent a message", { who }) : tr("Sent you a message"),
      url: `/messages/${chat.id}`,
    })
  );
}

/* ---------- "Share" in other apps ---------- */

let shared = null;
const listeners = new Set();
const setShared = (s) => {
  shared = s;
  listeners.forEach((l) => l());
};

/** What another app shared and nobody has used yet: { files: [File], text }, or null. */
export const useShared = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => shared
  );
export const clearShared = () => setShared(null);

async function toFile({ uri, name, type }) {
  // The app serves the other app's file to this page only, straight from where it is.
  const res = await fetch(Capacitor.convertFileSrc(uri));
  if (!res.ok) throw new Error("unreadable");
  const blob = await res.blob().catch(() => {
    throw new Error("no space");
  });
  if (!blob.size) throw new Error("unreadable");
  return new File([blob], name, { type: type?.includes("*") ? blob.type : type || blob.type });
}

/** Listens for shares. `onError(message)` when a file can't be read. */
export function listenForShares(onError) {
  if (!onPhone) return;
  quietly(
    Phone.addListener("share", async ({ files = [], text = "" }) => {
      const read = await Promise.allSettled(files.map(toFile));
      const good = read.filter((r) => r.status === "fulfilled").map((r) => r.value);
      const bad = read.filter((r) => r.status === "rejected");
      // Taking a file over from another app makes a copy of it. Picking it doesn't.
      if (bad.some((r) => r.reason?.message === "no space")) onError(tr("That's too big to hand over with the space left on your phone. Pick it here instead, with the + button."));
      else if (bad.length) onError(files.length === 1 ? tr("The other app didn't let Human read that file. Save it to your phone first, then pick it here.") : tr("{n} of {total} files couldn't be read.", { n: bad.length, total: files.length }));
      if (good.length || text) setShared({ files: good, text });
    })
  );
}
