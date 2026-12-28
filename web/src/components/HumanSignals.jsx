import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { timeAgo } from "../lib/format";
import Avatar from "./Avatar";
import Icon from "./Icon";
import Modal from "./Modal";
import { FEATURES } from "../lib/features";
import { signedIn } from "../lib/join";
import { announce, byKeyboard } from "../lib/a11y";
import { tr, trn } from "../lib/tr";

// ---------------------------------------------------------------------------------------
// Typed by hand
// ---------------------------------------------------------------------------------------

/** Same rule as the server (api/src/writing.rs), so the composer can say how it's going. */
const MIN_MS_PER_CHAR = 40;
const MAX_TYPED_CHUNK = 30;
const MAX_EVENTS = 20000;

export function writingStats(events, text) {
  let typed = 0;
  let pasted = 0;
  let edits = 0;
  for (const [, , del, ins, paste] of events) {
    const n = Array.from(ins).length;
    if (del) edits++;
    if (paste || n > MAX_TYPED_CHUNK) pasted += n;
    else typed += n;
  }
  const len = Array.from(text.trim()).length;
  const ms = events.length ? events[events.length - 1][0] : 0;
  const live = len > 0 && pasted <= Math.max(20, Math.floor(len / 20)) && ms >= len * MIN_MS_PER_CHAR;
  return { typed, pasted, edits, ms, live };
}

/**
 * Records how a text box is written: every change as [ms, position, deleted, inserted, pasted],
 * with positions in code points, so the server can replay it and viewers can watch it.
 */
export function useWritingLog() {
  const log = useRef([]);
  const start = useRef(null);
  const prev = useRef("");
  const paste = useRef(false);
  const [, setTick] = useState(0);
  const record = useCallback((next) => {
    const a = Array.from(prev.current);
    const b = Array.from(next);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    let j = 0;
    while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    const del = a.length - i - j;
    const ins = b.slice(i, b.length - j).join("");
    prev.current = next;
    if (!del && !ins) return;
    const now = performance.now();
    if (start.current === null) start.current = now;
    if (log.current.length < MAX_EVENTS) log.current.push([Math.round(now - start.current), i, del, ins, paste.current ? 1 : 0]);
    else log.current.overflow = true;
    paste.current = false;
    setTick((t) => t + 1);
  }, []);
  return {
    record,
    markPaste: () => (paste.current = true),
    reset: () => {
      log.current = [];
      start.current = null;
      prev.current = "";
      paste.current = false;
    },
    events: () => (log.current.overflow ? null : log.current),
    stats: (text) => writingStats(log.current, text),
  };
}

/** A live note under the words composer: typed by hand, or not because of pasting. */
export function TypingMeter({ stats, text }) {
  if (!text.trim()) return <span className="typing-meter muted tiny"><Icon name="keyboard" size={14} /> {tr("Words typed here get the Typed by hand mark")}</span>;
  if (stats.pasted > Math.max(20, Math.floor(Array.from(text.trim()).length / 20))) {
    return <span className="typing-meter warn tiny"><Icon name="keyboard" size={14} /> {tr("{pasted} characters pasted, so this won't be marked Typed by hand", { pasted: stats.pasted })}</span>;
  }
  return <span className="typing-meter on tiny"><Icon name="keyboard" size={14} /> {tr("Typing by hand · {typed}", { typed: trn(stats.typed, "{n} keystroke", "{n} keystrokes") })}{stats.edits ? ` · ${trn(stats.edits, "{n} correction", "{n} corrections")}` : ""}</span>;
}

const minutes = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return tr("{n}s", { n: s });
  const m = Math.floor(s / 60);
  return m < 60 ? (s % 60 ? tr("{m} min {s} s", { m, s: s % 60 }) : tr("{m} min", { m })) : tr("{h} h {m} min", { h: Math.floor(m / 60), m: m % 60 });
};

/** The mark on a words post typed in the app, which opens the replay. */
export function TypedStamp({ p, inline }) {
  const [open, setOpen] = useState(false);
  if (!p.typed_live || !p.writing) return null;
  return (
    <>
      <button
        className={inline ? "typed-stamp inline" : "typed-stamp"}
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        title={tr("Typed in Human over {time}, with almost nothing pasted. Click to watch it being written.", { time: minutes(p.writing.ms) })}
      >
        <Icon name="keyboard" size={13} />
        <span>{tr("Typed by hand")}</span>
        <span className="typed-play"><Icon name="play" size={10} /></span>
      </button>
      {open && <WritingReplay p={p} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Replays the keystrokes behind a words post, with pauses shortened. */
export function WritingReplay({ p, onClose }) {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState("");
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(2);
  useEffect(() => {
    api(`/posts/${p.id}/writing`).then((r) => setEvents(r.events)).catch((e) => setError(e.message));
  }, [p.id]);

  // Frames: the text after each event (as code points) and where the caret is.
  const frames = useMemo(() => {
    const out = [{ doc: [], caret: 0 }];
    let doc = [];
    for (const [, pos, del, ins] of events || []) {
      const add = Array.from(ins);
      doc = [...doc.slice(0, pos), ...add, ...doc.slice(pos + del)];
      out.push({ doc, caret: pos + add.length });
    }
    return out;
  }, [events]);

  useEffect(() => {
    if (!events || !playing) return;
    if (i >= events.length) {
      setPlaying(false);
      return;
    }
    const gap = i === 0 ? 300 : Math.min(events[i][0] - events[i - 1][0], 1200);
    const t = setTimeout(() => setI((x) => x + 1), Math.max(gap / speed, 4));
    return () => clearTimeout(t);
  }, [events, playing, i, speed]);

  const f = frames[i] || { doc: [], caret: 0 };
  const w = p.writing;
  const restart = () => { setI(0); setPlaying(true); };
  return (
    <Modal title={tr("Watch it being written")} onClose={onClose} wide>
      <div className="replay">
        <div className="replay-stats">
          <span>{tr("<a>{time}</a> writing", { time: minutes(w.ms), a: (c) => <b>{c}</b> })}</span>
          <span>{tr("<a>{typed}</a> keystrokes", { typed: w.typed, a: (c) => <b>{c}</b> })}</span>
          <span>{tr("<a>{edits}</a> corrections", { edits: w.edits, a: (c) => <b>{c}</b> })}</span>
          <span>{tr("<a>{pasted}</a> pasted", { pasted: w.pasted, a: (c) => <b>{c}</b> })}</span>
        </div>
        {error ? <p className="error">{error}</p> : !events ? <p className="muted">{tr("Loading…")}</p> : (
          <>
            <div className="replay-page" aria-live="off">
              {f.doc.slice(0, f.caret).join("")}
              <span className={playing ? "replay-caret blink" : "replay-caret"} />
              {f.doc.slice(f.caret).join("")}
            </div>
            <input
              type="range" className="replay-scrub" aria-valuetext={tr("{i} of {n} changes", { i, n: events.length })} min={0} max={events.length} value={i}
              onChange={(e) => { setPlaying(false); setI(Number(e.target.value)); }}
              aria-label={tr("Position in the replay")}
            />
            <div className="row gap replay-controls">
              {i >= events.length ? (
                <button className="btn primary small" onClick={restart}><Icon name="replay" size={15} /> {tr("Watch again")}</button>
              ) : (
                <button className="btn primary small" onClick={() => setPlaying(!playing)}><Icon name={playing ? "pause" : "play"} size={14} /> {playing ? tr("Pause") : tr("Play")}</button>
              )}
              <span className="grow" />
              {[1, 2, 5, 20].map((s) => (
                <button key={s} aria-pressed={s === speed} aria-label={tr("Speed {speed}×", { speed: s })} className={s === speed ? "chip on" : "chip"} onClick={() => setSpeed(s)}>{s}×</button>
              ))}
            </div>
            <p className="muted tiny">{tr("Every keystroke was recorded as {name} wrote this in Human, and the server checked that they add up to the post. Long pauses are shortened. It shows the words were typed, not whether they were copied from somewhere.", { name: p.author.username })}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------
// Polls
// ---------------------------------------------------------------------------------------

export const POLL_HOURS = [[1, trn(1, "{n} hour", "{n} hours")], [24, trn(1, "{n} day", "{n} days")], [72, trn(3, "{n} day", "{n} days")], [168, trn(7, "{n} day", "{n} days")]];

export function PollEditor({ value, onChange }) {
  if (!value) {
    return <button className="btn small" onClick={() => onChange({ options: ["", ""], hours: 24 })}><Icon name="poll" size={15} /> {tr("Add a poll")}</button>;
  }
  const set = (k, v) => onChange({ ...value, [k]: v });
  return (
    <div className="poll-editor">
      {value.options.map((o, k) => (
        <div key={k} className="row gap">
          <input
            value={o} maxLength={60} placeholder={tr("Choice {x}", { x: k + 1 })} aria-label={tr("Choice {x}", { x: k + 1 })}
            onChange={(e) => set("options", value.options.map((x, j) => (j === k ? e.target.value : x)))}
          />
          {value.options.length > 2 && <button className="icon-btn" aria-label={tr("Remove choice")} onClick={() => set("options", value.options.filter((_, j) => j !== k))}><Icon name="close" size={16} /></button>}
        </div>
      ))}
      <div className="row gap">
        {value.options.length < 4 && <button className="btn link small" onClick={() => set("options", [...value.options, ""])}>{tr("+ Add a choice")}</button>}
        <span className="grow" />
        <label className="small muted">{tr("Runs for")}{" "}
          <select value={value.hours} onChange={(e) => set("hours", Number(e.target.value))}>
            {POLL_HOURS.map(([h, l]) => <option key={h} value={h}>{l}</option>)}
          </select>
        </label>
        <button className="btn link small danger" onClick={() => onChange(null)}>{tr("Remove poll")}</button>
      </div>
    </div>
  );
}

export const pollReady = (poll) => !poll || (poll.options.every((o) => o.trim()) && new Set(poll.options.map((o) => o.trim().toLowerCase())).size === poll.options.length);

function left(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  const h = Math.floor(ms / 3600000);
  if (h >= 24) return tr("{n}d left", { n: Math.floor(h / 24) });
  if (h >= 1) return tr("{n}h left", { n: h });
  return tr("{n}m left", { n: Math.max(1, Math.ceil(ms / 60000)) });
}

export function Poll({ p, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useRef(null);
  const poll = p.poll;
  if (!poll) return null;
  const vote = async (k) => {
    if (!signedIn(tr("vote in polls"))) return;
    setBusy(true);
    setError("");
    try {
      onChanged?.(await api(`/posts/${p.id}/vote`, { method: "POST", body: { choice: k } }));
      announce(tr("You voted for {text}", { text: poll.options[k].text }));
      // The choices turn into results, which can't hold the keyboard.
      if (byKeyboard()) box.current?.focus({ preventScroll: true });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const canVote = !poll.closed && poll.voted == null;
  const top = poll.results_visible ? Math.max(...poll.options.map((o) => o.votes || 0)) : 0;
  return (
    <div className="poll" ref={box} tabIndex={-1} role="group" aria-label={tr("Poll")} onClick={(e) => e.stopPropagation()}>
      {poll.options.map((o, k) => {
        const pct = poll.total ? Math.round(((o.votes || 0) * 100) / poll.total) : 0;
        if (canVote) {
          return <button key={k} className="poll-choice" disabled={busy} onClick={() => vote(k)}>{o.text}</button>;
        }
        return (
          <div key={k} className={`poll-result${poll.voted === k ? " mine" : ""}${poll.results_visible && o.votes === top && top > 0 ? " top" : ""}`}>
            <div className="poll-bar" style={{ width: `${poll.results_visible ? pct : 0}%` }} />
            <span className="poll-text">{o.text}{poll.voted === k && <Icon name="check" size={14} stroke={2.6} label={tr("your vote")} />}</span>
            {poll.results_visible && <span className="poll-pct">{pct}%</span>}
          </div>
        );
      })}
      <div className="muted tiny">
        {trn(poll.total, "{n} vote", "{n} votes")} · {poll.closed ? tr("Final results") : left(poll.closes_at)}
        {canVote && ` · ${tr("results show after you vote")}`}
      </div>
      {error && <div role="alert" className="error tiny">{error}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Descriptions (alt text)
// ---------------------------------------------------------------------------------------

/** "ALT" on a photo: shows what the poster wrote about it. */
export function AltBadge({ m }) {
  const [open, setOpen] = useState(false);
  if (!m.alt) return null;
  return (
    <>
      <button className="alt-badge" onClick={(e) => { e.stopPropagation(); setOpen(!open); }} aria-expanded={open} aria-label={tr("Show description")}>{tr("ALT")}</button>
      {open && <div className="alt-text" onClick={(e) => { e.stopPropagation(); setOpen(false); }}>{m.alt}</div>}
    </>
  );
}

export function AltEditor({ items, value, onChange }) {
  return (
    <div className="alt-editor">
      <p className="muted tiny">{tr("Say what's in each photo or video, for people who use screen readers. Written by you, never generated.")}</p>
      {items.map((f, k) => (
        <div key={f.key || k} className="alt-row">
          {f.isVideo || f.media_type === "video" ? <video src={f.preview || f.thumb_url || f.url} muted /> : <img src={f.preview || f.thumb_url || f.url} alt="" />}
          <textarea
            rows={2} maxLength={500} placeholder={tr("e.g. My grandmother's hands kneading bread on a floury table")}
            value={value[k] || ""} aria-label={tr("Description of item {i}", { i: k + 1 })}
            onChange={(e) => { const next = [...value]; next[k] = e.target.value; onChange(next); }}
          />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// The daily prompt
// ---------------------------------------------------------------------------------------

export function usePrompt() {
  const [prompt, setPrompt] = useState(null);
  const load = useCallback(() => (FEATURES.dailyPrompt ? api("/prompt/today").then(setPrompt).catch(() => {}) : Promise.resolve()), []);
  useEffect(() => {
    load();
    window.addEventListener("prompt-changed", load);
    return () => window.removeEventListener("prompt-changed", load);
  }, [load]);
  return prompt;
}

function hoursLeft(iso) {
  const h = Math.max(0, Math.floor((new Date(iso).getTime() - Date.now()) / 3600000));
  return h >= 1 ? tr("{n}h left", { n: h }) : tr("under an hour left");
}

/** Today's prompt at the top of Home. */
export function PromptCard({ prompt, onAnswer }) {
  if (!prompt || !FEATURES.dailyPrompt) return null;
  return (
    <section className={prompt.answered ? "prompt-card done" : "prompt-card"} aria-label={tr("Today's prompt")}>
      <div className="prompt-top">
        <span className="prompt-kicker"><Icon name="sun" size={14} /> {tr("Today's prompt")}</span>
        <span className="grow" />
        {prompt.streak > 0 && <span className="prompt-streak" title={tr("Days in a row you answered")}><Icon name="flame" size={14} /> {prompt.streak}</span>}
        <span className="muted tiny">{hoursLeft(prompt.ends_at)}</span>
      </div>
      <h2 className="prompt-text">{prompt.text}</h2>
      {prompt.answered ? (
        <div className="row gap wrap">
          <span className="small"><Icon name="check" size={14} stroke={2.6} /> {tr("You answered.")}</span>
          <span className="grow" />
          <Link className="btn small primary" to="/prompt">{trn(prompt.answer_count, "See {n} answer", "See {n} answers")}</Link>
        </div>
      ) : (
        <>
          <div className="row gap wrap">
            <button className="btn primary small" onClick={() => onAnswer("photo")}><Icon name="camera" size={15} /> {tr("Shoot it live")}</button>
            <button className="btn small" onClick={() => onAnswer("text")}><Icon name="keyboard" size={15} /> {tr("Write it")}</button>
            <span className="grow" />
            <Link className="btn link small muted" to="/prompt"><Icon name="lock" size={13} /> {trn(prompt.answer_count, "{n} answer", "{n} answers")}</Link>
          </div>
          <p className="muted tiny prompt-rule">{tr("Answers are made right now: a photo from the in-app camera, or words typed here. You'll see everyone else's once you've answered.")}</p>
        </>
      )}
    </section>
  );
}

/** "Answer to the daily prompt" above a post that answers one. */
export function PromptLine({ p }) {
  if (!p.prompt || !FEATURES.dailyPrompt) return null;
  return (
    <Link className="prompt-line plain" to={`/prompt/${p.prompt.day}`} onClick={(e) => e.stopPropagation()}>
      <Icon name="sun" size={13} /> <span className="muted">{tr("Daily prompt")} ·</span> <span className="prompt-line-text">{p.prompt.text}</span>
    </Link>
  );
}

// ---------------------------------------------------------------------------------------
// Quote posts
// ---------------------------------------------------------------------------------------

/** The quoted post inside a quote: a small card that opens it. */
export function QuoteEmbed({ p, still }) {
  if (!p.quote_of) return null;
  const q = p.quoted;
  if (!q) return <div className="quote-embed gone muted small">{tr("This post is no longer available.")}</div>;
  const m = q.media?.[0];
  const body = (
    <>
      <div className="quote-head">
        <Avatar user={q.author} size={20} />
        <b>{q.author.username}</b>
        <span className="muted">· {timeAgo(q.created_at)}</span>
      </div>
      <div className="quote-body">
        {m && <img className="quote-thumb" src={m.thumb_url || m.url} alt={m.alt || ""} />}
        <div className="quote-text">
          {q.kind === "video" && q.title && <b>{q.title} </b>}
          {q.caption ? q.caption.slice(0, 280) + (q.caption.length > 280 ? "…" : "") : !m ? "" : <span className="muted">{q.kind === "reel" || q.kind === "video" ? tr("Video") : tr("Photo")}</span>}
          {q.poll && <div className="muted tiny">{`${tr("Poll")} · ${trn(q.poll.total, "{n} vote", "{n} votes")}`}</div>}
        </div>
      </div>
    </>
  );
  if (still) return <div className="quote-embed">{body}</div>;
  return <Link to={`/p/${q.id}`} className="quote-embed plain" onClick={(e) => e.stopPropagation()}>{body}</Link>;
}

/** "3 quotes" under a post, opening the posts that quote it. */
export function QuotesLink({ p }) {
  const [list, setList] = useState(null);
  if (!p.quote_count) return null;
  return (
    <>
      <button className="btn link tiny muted" onClick={() => api(`/posts/${p.id}/quotes`).then(setList).catch(() => {})}>
        {trn(p.quote_count, "{n} quote", "{n} quotes")}
      </button>
      {list && (
        <Modal title={tr("Quotes")} onClose={() => setList(null)}>
          {list.map((q) => (
            <Link key={q.id} to={`/p/${q.id}`} className="quote-row plain" onClick={() => setList(null)}>
              <Avatar user={q.author} size={32} />
              <div><b>{q.author.username}</b> <span className="muted tiny">{timeAgo(q.created_at)}</span><div className="small">{q.caption}</div></div>
            </Link>
          ))}
        </Modal>
      )}
    </>
  );
}
