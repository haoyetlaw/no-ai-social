/**
 * Messages on their way. A message shows in the chat as soon as it's sent, and when the connection
 * is gone it waits here and goes out by itself once it's back, also when another page is open.
 *
 * Every message has a key, so the server takes it once however often it's tried (api/src/once.rs).
 * Written messages also survive the app closing. Then they aren't sent by themselves any more:
 * hours later that could surprise someone, so the chat asks.
 */
import { useSyncExternalStore } from "react";
import { newKey } from "./api";
import { onForget } from "./cache";
import { sendMessage } from "./chat";
import { draftOf, draftsNamed, keepDraft } from "./drafts";
import { retryable, sleep } from "./sending";

/** Without a connection for this long, it stops trying and offers a button. */
const GIVE_UP_MS = 15 * 60 * 1000;
const KEPT = "out:";
const NONE = [];

/** chat id → [{ key, msg, show, at, state: "sending" | "waiting" | "failed" }], oldest first */
let boxes = new Map();
/** chat id → the end of the line: messages of one chat go out one after another. */
let lines = new Map();
let stop = new AbortController();
const watching = new Set();
const sentBy = new Set();

/** Held while a message is being sent, so that other tabs know it isn't stuck. */
const busyName = (key) => `out:${key}`;
const holding = (key, job) => (navigator.locks ? navigator.locks.request(busyName(key), job) : job());
const heldNames = async () => new Set(((await navigator.locks?.query())?.held || []).map((l) => l.name));

const boxOf = (chat) => boxes.get(chat) || NONE;
function change(chat, list) {
  boxes = new Map(boxes).set(chat, list);
  watching.forEach((fn) => fn());
}
const patch = (chat, key, p) => change(chat, boxOf(chat).map((x) => (x.key === key ? { ...x, ...p } : x)));

function drop(chat, key, me) {
  const gone = boxOf(chat).find((x) => x.key === key);
  change(chat, boxOf(chat).filter((x) => x.key !== key));
  keepDraft(KEPT + key, me, null);
  return gone;
}

onForget(() => {
  stop.abort();
  stop = new AbortController();
  boxes = new Map();
  lines = new Map();
  watching.forEach((fn) => fn());
});

/** What's on its way in a chat. */
export const useOutbox = (chat) =>
  useSyncExternalStore(
    (fn) => {
      watching.add(fn);
      return () => watching.delete(fn);
    },
    () => boxOf(chat)
  );

/** Calls `fn(chat, message)` with the server's copy of each message that went out. */
export function onSent(fn) {
  sentBy.add(fn);
  return () => sentBy.delete(fn);
}

/** Resolves when nothing is being sent in this chat at this moment. */
export const settled = (chat) => boxOf(chat).find((x) => x.trying)?.trying.catch(() => {}) || Promise.resolve();

async function deliver(me, chat, key) {
  const { signal } = stop;
  const since = Date.now();
  for (let n = 0; ; n++) {
    const entry = boxOf(chat).find((x) => x.key === key);
    if (!entry || signal.aborted) return null;
    try {
      const trying = sendMessage(me, chat, { ...entry.msg, key });
      patch(chat, key, { trying });
      const m = await trying;
      if (signal.aborted) return null;
      // Tell the chat first, so the message never disappears in between.
      await Promise.all([...sentBy].map((fn) => fn(chat, m)));
      drop(chat, key, me.id);
      return m;
    } catch (e) {
      if (signal.aborted) return null;
      patch(chat, key, { trying: null });
      if (!retryable(e)) {
        drop(chat, key, me.id);
        throw e;
      }
      if (Date.now() - since > GIVE_UP_MS) {
        patch(chat, key, { state: "failed" });
        return null;
      }
      patch(chat, key, { state: "waiting" });
      await sleep(Math.min(1000 * 2 ** n, 20_000), signal, { online: true }).catch(() => {});
    }
  }
}

function lineUp(me, chat, key) {
  const before = lines.get(chat) || Promise.resolve();
  const job = holding(key, () => before.then(() => deliver(me, chat, key)));
  lines.set(chat, job.catch(() => {}));
  return job;
}

/**
 * Sends a message (as sendMessage in chat.js takes it). `show` is what the chat displays meanwhile.
 * Resolves with the server's copy, or null when it stays here because of the connection. Throws
 * when the server refuses it; then it's gone from here.
 */
export function post(me, chat, msg, show) {
  const entry = { key: newKey(), msg, show, at: new Date().toISOString(), state: "sending" };
  change(chat, [...boxOf(chat), entry]);
  if (msg.kind === "text") keepDraft(KEPT + entry.key, me.id, { chat, msg, show, at: entry.at }, { now: true });
  return lineUp(me, chat, entry.key);
}

export function tryAgain(me, chat, key) {
  patch(chat, key, { state: "sending" });
  return lineUp(me, chat, key);
}

export const throwAway = (me, chat, key) => drop(chat, key, me.id);

let looked = null;
/** Finds what was still waiting when the app closed. */
export async function findUnsent(me) {
  if (looked === me.id) return;
  looked = me.id;
  const { signal } = stop;
  const names = await draftsNamed(KEPT);
  const busy = await heldNames();
  for (const name of names) {
    const key = name.slice(KEPT.length);
    if (busy.has(busyName(key))) continue; // another tab is sending it
    const kept = await draftOf(name, me.id);
    if (signal.aborted) return;
    if (!kept || boxOf(kept.chat).some((x) => x.key === key)) continue;
    const { chat, ...entry } = kept;
    change(chat, [...boxOf(chat), { ...entry, key, state: "failed" }].sort((a, b) => (a.at < b.at ? -1 : 1)));
  }
}
onForget(() => (looked = null));
