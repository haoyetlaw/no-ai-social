import { useEffect, useRef, useState } from "react";
import { isEnter } from "../lib/keys";
import { announce } from "../lib/a11y";
import { tr, trn } from "../lib/tr";
import { clock, MAX_LINES, MAX_TEXT, parseClock, readSubtitles, useSubtitlesOn } from "../lib/subtitles";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import Modal from "./Modal";

/** The words over the picture. */
export function SubtitleText({ text }) {
  return text ? <div className="subs"><span dir="auto">{text}</span></div> : null;
}

/** CC: turns subtitles on or off for every video. Only there when this one has them. */
export function SubtitlesButton({ media, className, size, tabIndex, hint = "" }) {
  const [on, flip] = useSubtitlesOn();
  if (!media.subtitles) return null;
  return (
    <button type="button" className={className} onClick={(e) => { e.stopPropagation(); flip(); }} aria-pressed={on} aria-label={tr("Subtitles") + hint} title={(on ? tr("Hide subtitles") : tr("Show subtitles")) + hint} tabIndex={tabIndex}>
      <Icon name="cc" size={size} filled={on} />
    </button>
  );
}

/** One row for each video of a post, with a button that opens the editor. */
export function SubtitlesRows({ items, onOpen }) {
  const several = items.length > 1;
  return (
    <div className="subs-rows">
      <p className="muted tiny">{tr("For people who are deaf or hard of hearing, and anyone watching without sound. Written by you, never generated.")}</p>
      {items.map((v) => (
        <div key={v.key} className="subs-row">
          <video src={v.src} poster={v.poster} muted preload="metadata" aria-hidden="true" tabIndex={-1} />
          <span className="grow small">{several && <b>{tr("Video {n}", { n: v.number })} </b>}<span className="muted">{v.wait || (v.count == null ? tr("Has subtitles") : v.count ? trn(v.count, "{n} line", "{n} lines") : tr("No subtitles yet"))}</span></span>
          <button type="button" className="btn small" disabled={!!v.wait} onClick={() => onOpen(v)} aria-label={several ? (v.count === 0 ? tr("Add subtitles of video {n}", { n: v.number }) : tr("Edit subtitles of video {n}", { n: v.number })) : undefined}>
            {v.count === 0 ? tr("Add subtitles") : tr("Edit subtitles")}
          </button>
        </div>
      ))}
    </div>
  );
}

function TimeInput({ value, label, onChange }) {
  const [typed, setTyped] = useState(null);
  const done = () => {
    const ms = typed == null ? null : parseClock(typed);
    if (ms != null) onChange(ms);
    setTyped(null);
  };
  return (
    <input
      className="subs-time"
      aria-label={label}
      value={typed ?? clock(value)}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        const step = { ArrowUp: 100, ArrowDown: -100 }[e.key];
        if (e.key === "Enter") done();
        if (!step) return;
        e.preventDefault();
        setTyped(null);
        onChange(Math.max(0, value + step));
      }}
    />
  );
}

const LINE_MS = 2500;
const byStart = (a, b) => a.start - b.start;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Type subtitles while the video plays, or bring a file. */
export function SubtitleEditor({ src, fallback, value, onSave, onClose }) {
  const nextId = useRef(1);
  const withIds = (list) => list.map((l) => ({ ...l, id: nextId.current++ }));
  const [lines, setLines] = useState(() => withIds(value));
  const [error, setError] = useState("");
  const [now, setNow] = useState(0);
  const [url, setUrl] = useState(src);
  const video = useRef(null);
  const picker = useRef(null);
  const list = useRef(null);
  const focusOn = useRef(null);

  const finished = lines.map(({ start, end, text }) => ({ start, end, text: text.trim() })).filter((l) => l.text).sort(byStart);
  const length = () => (Number.isFinite(video.current?.duration) ? Math.round(video.current.duration * 1000) : Infinity);
  const at = () => Math.round((video.current?.currentTime || 0) * 1000);
  const patch = (id, p) => { setError(""); setLines((old) => old.map((l) => (l.id === id ? { ...l, ...p } : l))); };

  const close = async () => {
    if (!same(finished, value) && !(await ask(tr("Discard these changes?"), { body: tr("The subtitles you changed here will be lost."), confirm: tr("Discard"), cancel: tr("Keep editing"), danger: true }))) return;
    onClose();
  };

  useEffect(() => {
    if (focusOn.current == null) return;
    const el = list.current?.querySelector(`[data-line="${focusOn.current}"] textarea`);
    focusOn.current = null;
    el?.focus();
    el?.scrollIntoView({ block: "nearest" });
  }, [lines]);

  const addAt = (start, from = lines) => {
    if (from.length >= MAX_LINES) return setError(tr("A video can have up to {max} lines of subtitles.", { max: MAX_LINES }));
    const from0 = Math.max(0, Math.min(start, length() - 500));
    const next = from.filter((l) => l.start > from0).sort(byStart)[0];
    const end = Math.max(from0 + 300, Math.min(from0 + LINE_MS, length(), next?.start ?? Infinity));
    const id = nextId.current++;
    focusOn.current = id;
    setError("");
    setLines([...from, { id, start: from0, end, text: "" }].sort(byStart));
  };

  // Enter ends the line where the video is now, and goes on to the next.
  const finish = (line) => {
    const t = at();
    const end = !video.current?.paused && t > line.start + 300 ? t : line.end;
    const list0 = lines.map((l) => (l.id === line.id ? { ...l, end } : l));
    const next = list0[list0.findIndex((l) => l.id === line.id) + 1];
    if (next || end >= length() - 300) {
      focusOn.current = next?.id ?? null;
      return setLines(list0);
    }
    addAt(end, list0);
  };

  const bring = async (file) => {
    picker.current.value = "";
    if (!file) return;
    try {
      const all = await readSubtitles(file);
      const fits = all.filter((l) => l.start < length());
      if (!fits.length) throw new Error(tr("Those subtitles all start after this video ends. Is it the right file?"));
      if (finished.length && !(await ask(tr("Replace the subtitles you have?"), { body: trn(finished.length, "The {n} line here will be replaced by {lines} from the file.", "The {n} lines here will be replaced by {lines} from the file.", { lines: trn(fits.length, "{n} line", "{n} lines") }), confirm: tr("Replace") }))) return;
      setLines(withIds(fits));
      setError(fits.length < all.length ? trn(all.length - fits.length, "{n} line after the end of the video were left out.", "{n} lines after the end of the video were left out.") : "");
      announce(trn(fits.length, "{n} line added", "{n} lines added"));
    } catch (e) {
      setError(e.message);
    }
  };

  const save = () => {
    const wrong = finished.find((l) => l.end <= l.start) || finished.find((l) => l.start >= length());
    if (wrong) return setError(wrong.end <= wrong.start ? tr("“{text}” has to end after it starts.", { text: wrong.text.slice(0, 40) }) : tr("“{text}” starts after the video ends.", { text: wrong.text.slice(0, 40) }));
    onSave(finished);
  };

  const play = (line) => {
    video.current.currentTime = line.start / 1000;
    video.current.play().catch(() => {});
  };
  const shown = finished.filter((l) => l.start <= now && now < l.end).map((l) => l.text).join("\n");

  return (
    <Modal
      wide
      layer="over-create"
      title={tr("Subtitles")}
      onClose={close}
      footer={
        <div className="row gap">
          {error && <span role="alert" className="error small grow">{error}</span>}
          <span className="grow" />
          <button type="button" className="btn" onClick={close}>{tr("Cancel")}</button>
          <button type="button" className="btn primary" onClick={save}>{tr("Done")}</button>
        </div>
      }
    >
      <div className="subs-stage">
        <video
          ref={video}
          src={url}
          controls
          controlsList="nofullscreen"
          disablePictureInPicture
          playsInline
          aria-label={tr("Your video")}
          onError={() => fallback && url !== fallback && setUrl(fallback)}
          onTimeUpdate={() => setNow(at())}
          onSeeked={() => setNow(at())}
        />
        <SubtitleText text={shown} />
      </div>
      <div className="row gap subs-tools">
        <button type="button" className="btn small" onClick={() => addAt(at())}><Icon name="plus" size={16} /> {tr("Add a line here")}</button>
        <button type="button" className="btn small" onClick={() => picker.current.click()}>{tr("Upload a file")}</button>
        <input ref={picker} type="file" accept=".srt,.vtt,text/vtt,application/x-subrip" hidden onChange={(e) => bring(e.target.files[0])} />
        {lines.length > 0 && <button type="button" className="btn link small" onClick={() => { setLines([]); setError(""); }}>{tr("Remove all")}</button>}
      </div>
      {lines.length ? (
        <>
          <p className="muted tiny">{tr("Press Enter to end a line and start the next. Include sounds that matter, like [laughter].")}</p>
          <ol className="subs-list" ref={list}>
            {lines.map((l, i) => (
              <li key={l.id} data-line={l.id} className={l.start <= now && now < l.end ? "on" : ""}>
                <div className="subs-times">
                  <TimeInput label={tr("Line {n} starts", { n: i + 1 })} value={l.start} onChange={(start) => patch(l.id, { start, end: l.end > start ? l.end : start + LINE_MS })} />
                  <TimeInput label={tr("Line {n} ends", { n: i + 1 })} value={l.end} onChange={(end) => patch(l.id, { end })} />
                </div>
                <textarea
                  rows={2}
                  maxLength={MAX_TEXT}
                  dir="auto"
                  aria-label={tr("Line {n}", { n: i + 1 })}
                  placeholder={tr("What is said")}
                  value={l.text}
                  onChange={(e) => patch(l.id, { text: e.target.value })}
                  onKeyDown={(e) => {
                    if (!isEnter(e) || e.shiftKey) return;
                    e.preventDefault();
                    if (l.text.trim()) finish(l);
                  }}
                />
                <button type="button" className="icon-btn" onClick={() => play(l)} aria-label={tr("Play line {n}", { n: i + 1 })} title={tr("Play from here")}><Icon name="play" size={16} /></button>
                <button type="button" className="icon-btn" onClick={() => setLines(lines.filter((x) => x.id !== l.id))} aria-label={tr("Remove line {n}", { n: i + 1 })} title={tr("Remove")}><Icon name="close" size={16} /></button>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="muted small">{tr("Play the video and stop where someone speaks. Then add a line and type what they say. Or upload an .srt or .vtt file if you have one.")}</p>
      )}
    </Modal>
  );
}
