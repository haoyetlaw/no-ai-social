/**
 * Searching messages on this device.
 *
 * The server can't read encrypted messages, so it can't search them. This goes through your
 * chats from newest to oldest, opens each message here, and keeps the text in memory while the
 * app is open. Nothing readable is written to disk or sent anywhere, including what you search.
 */
import { useEffect, useReducer, useRef, useState } from "react";
import { api } from "./api";
import { onForget } from "./cache";
import { openMessages } from "./e2ee";
import { onRestored } from "./keyBackup";
import { live } from "./live";

const ALL = "all";
const KINDS = ["text", "image", "video"];
const HITS = 40; // matches to show before asking whether to go on
const PAGES = 20; // and pages to go through (300 messages each)

let docs = new Map(); // message id -> { id, conv, at, sender, kind, text, folded }
let locked = new Map(); // id of a message this browser has no key for -> its conversation
let feeds = new Map(); // conversation id or "all" -> { next, at }; next is null at the end
let loading = new Map(); // same keys -> page in flight
let stopListening = null;
const watchers = new Set(); // searches on screen: called with true when they must start over

const tell = (restart = false) => watchers.forEach((fn) => fn(restart));

function clear() {
  // New maps, so a page still on its way lands in the old ones.
  docs = new Map();
  locked = new Map();
  feeds = new Map();
  loading = new Map();
  tell(true);
}
onRestored(clear); // more messages can be read than before
onForget(() => {
  stopListening?.();
  stopListening = null;
  clear();
});

/** Lower case and without accents, so "cafe" finds "Café". */
const fold = (text) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

function add(into, m) {
  if (!m.body || m.deleted || !KINDS.includes(m.kind)) return into.delete(m.id);
  into.set(m.id, { id: m.id, conv: m.conversation_id, at: m.created_at, sender: m.sender, kind: m.kind, text: m.body, folded: fold(m.body) });
}

/** Keeps what was already gone through current while the app is open. */
function listen(me) {
  stopListening ||= live.on(async (ev) => {
    if (["message", "restore", "edit"].includes(ev.type)) {
      const into = docs;
      const m = { ...ev.message }; // the chat on screen opens the original
      await openMessages(me, [m]).catch(() => {});
      add(into, m);
      tell();
    }
    if (ev.type === "unsend") {
      docs.delete(ev.message_id);
      tell();
    }
    if (ev.type === "cleared") clear(); // deleted here or on another device
    if (ev.type === "reconnected") clear(); // may have missed new or unsent messages
  });
}

const timeOf = (cursor) => Number(cursor.split("_")[0]);

/** Where to go on for one chat: whichever got further back, it or the search through all chats. */
function placeOf(convId) {
  const own = feeds.get(convId);
  const all = feeds.get(ALL);
  if (!own || !all || convId === ALL) return own || all;
  if (own.next === null || all.next === null) return own.next === null ? own : all;
  return timeOf(own.next) <= timeOf(all.next) ? own : all;
}

/** Goes one page further back. */
function further(me, convId) {
  if (loading.has(convId)) return loading.get(convId);
  listen(me);
  const [into, shut, places, jobs] = [docs, locked, feeds, loading];
  const from = placeOf(convId);
  const job = (async () => {
    const params = new URLSearchParams();
    if (convId !== ALL) params.set("conversation", convId);
    if (from?.next) params.set("before", from.next);
    const r = await api(`/messages/searchable?${params}`);
    await openMessages(me, r.items, { keep: false });
    for (const m of r.items) {
      if (m.e2eeMissing) shut.set(m.id, m.conversation_id);
      add(into, m);
    }
    places.set(convId, { next: r.next_cursor, at: r.items.at(-1)?.created_at || from?.at });
  })().finally(() => jobs.delete(convId));
  jobs.set(convId, job);
  return job;
}

const wordsOf = (q) => fold(q).split(/\s+/).filter(Boolean);

function find(words, convId) {
  const hits = [];
  for (const d of docs.values()) if ((convId === ALL || d.conv === convId) && words.every((w) => d.folded.includes(w))) hits.push(d);
  return hits.sort((a, b) => new Date(b.at) - new Date(a.at));
}

/**
 * Searches as you type: { hits, busy, done, reached, missing, error, more }.
 * `reached` is how far back it got, `missing` how many messages this browser has no key for.
 * It pauses once it has found plenty or gone far; `more()` goes on. Pass no convId for all chats.
 */
export function useMessageSearch(me, q, convId = ALL) {
  const words = wordsOf(q).join(" ");
  const [round, setRound] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [, redraw] = useReducer((n) => n + 1, 0);
  const [start, startOver] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    const on = (restart) => (restart ? startOver() : redraw());
    watchers.add(on);
    return () => watchers.delete(on);
  }, []);
  const key = `${convId} ${words}`;
  const lastKey = useRef(key);
  useEffect(() => {
    if (lastKey.current !== key) {
      lastKey.current = key;
      if (round !== 1) return setRound(1); // runs again with a fresh allowance
    }
    if (!words) return;
    let stopped = false;
    (async () => {
      setBusy(true);
      setError("");
      try {
        for (let page = 0; page < PAGES && !stopped; page++) {
          if (placeOf(convId)?.next === null || find(words.split(" "), convId).length >= HITS * round) break;
          await further(me, convId);
          if (!stopped) redraw();
          await new Promise((r) => setTimeout(r)); // let the page draw and take input
        }
      } catch (e) {
        if (!stopped) setError(e.message);
      }
      if (!stopped) setBusy(false);
    })();
    return () => {
      stopped = true;
    };
  }, [me, key, words, convId, round, start]);
  const place = placeOf(convId);
  const hits = words ? find(words.split(" "), convId) : [];
  return {
    hits: hits.slice(0, HITS * round),
    busy,
    error,
    done: place?.next === null && hits.length <= HITS * round,
    reached: place?.at,
    missing: convId === ALL ? locked.size : [...locked.values()].filter((c) => c === convId).length,
    more: () => setRound((n) => n + 1),
  };
}

/** The part of a message around the first match, cut into [text, matched?] pieces. */
export function snippet(text, q, room = 90) {
  const words = wordsOf(q);
  // Folding can change lengths, so remember which letter each folded one came from.
  let folded = "";
  const from = [];
  let at = 0;
  for (const c of text) {
    const f = fold(c);
    for (let i = 0; i < f.length; i++) from.push(at);
    folded += f;
    at += c.length;
  }
  from.push(text.length);
  const spans = [];
  for (const w of words) {
    for (let i = folded.indexOf(w); i >= 0; i = folded.indexOf(w, i + w.length)) {
      let end = from[i + w.length];
      if (end === from[i + w.length - 1]) end += 1; // ended inside a letter that folds to several
      spans.push([from[i], end]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const first = spans[0]?.[0] || 0;
  let start = Math.max(0, first - 24);
  if (start > 0) start = text.indexOf(" ", start) + 1 || start;
  if (start > first) start = first;
  const stop = Math.min(text.length, start + room);
  const parts = start > 0 ? [["…", false]] : [];
  let pos = start;
  for (const [a, b] of spans) {
    if (b <= pos || a >= stop) continue;
    if (a > pos) parts.push([text.slice(pos, a), false]);
    parts.push([text.slice(Math.max(a, pos), Math.min(b, stop)), true]);
    pos = Math.min(b, stop);
  }
  if (pos < stop) parts.push([text.slice(pos, stop), false]);
  if (stop < text.length) parts.push(["…", false]);
  return parts;
}
