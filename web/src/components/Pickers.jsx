import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { checkFile, describe, upload, uploadMedia } from "../lib/upload";
import { useDebounced } from "../lib/hooks";
import { duration } from "../lib/format";
import { tr } from "../lib/tr";
import Icon from "./Icon";

export function GifPicker({ onPick, onClose }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState(null);
  const [source, setSource] = useState("");
  const term = useDebounced(q, 300);
  useEffect(() => {
    let live = true;
    api(`/gifs/search?q=${encodeURIComponent(term)}`)
      .then((r) => live && (setItems(r.items), setSource(r.source)))
      .catch(() => live && setItems([]));
    return () => (live = false);
  }, [term]);
  return (
    <div className="picker">
      <div className="picker-head">
        <input autoFocus placeholder={tr("Search GIFs")} value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={18} /></button>
      </div>
      <div className="gif-grid">
        {items?.map((g) => (
          <button key={g.url} className="gif" onClick={() => onPick(g.url)} title={g.title}>
            <img src={g.preview} alt={g.title} loading="lazy" />
          </button>
        ))}
        {items?.length === 0 && <p className="muted small">{tr("No GIFs found.")}</p>}
      </div>
      {source === "samples" && <p className="muted tiny">{tr("Sample GIFs. Add a GIPHY key to search all GIFs.")}</p>}
      {source === "giphy" && <p className="muted tiny">{tr("Powered by GIPHY")}</p>}
    </div>
  );
}

export const STICKER_PACKS = {
  Faces: ["😀", "😂", "🥹", "😍", "😎", "🤔", "😴", "😭", "😡", "🥳", "🤯", "😇"],
  Hands: ["👍", "👎", "👏", "🙌", "🙏", "👋", "🤝", "✌️", "🤞", "💪", "👌", "🫶"],
  Things: ["❤️", "🔥", "✨", "🎉", "💯", "⭐", "🌈", "☕", "🍕", "🎂", "🎵", "📸"],
  Animals: ["🐶", "🐱", "🦊", "🐼", "🐨", "🦁", "🐸", "🐵", "🦄", "🐝", "🐙", "🐧"],
};

export function StickerPicker({ onPick, onClose }) {
  const [pack, setPack] = useState(tr("Faces"));
  return (
    <div className="picker">
      <div className="picker-head">
        <div className="pack-tabs">
          {Object.keys(STICKER_PACKS).map((p) => (
            <button key={p} className={p === pack ? "chip on" : "chip"} onClick={() => setPack(p)}>{p}</button>
          ))}
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={18} /></button>
      </div>
      <div className="sticker-grid">
        {STICKER_PACKS[pack].map((s) => (
          <button key={s} className="sticker" onClick={() => onPick(s)}>{s}</button>
        ))}
      </div>
    </div>
  );
}

/**
 * Voice messages: tap the mic, see a live waveform and timer, then send,
 * stop to listen back first, or throw it away. Calls onDone(media) after upload.
 * onActive(true/false) lets the composer hide other buttons while recording.
 */
/** `send(file, { ms, peaks })`: sends the recording another way, such as encrypted, instead of uploading it for onDone. */
export function VoiceRecorder({ onDone, onCancel, onActive, send, maxMs = 300000 }) {
  const [state, setState] = useState("idle"); // idle | recording | review | uploading
  const [ms, setMs] = useState(0);
  const [error, setError] = useState("");
  const [bars, setBars] = useState([]);
  const [review, setReview] = useState(null); // { url, file, peaks }
  const rec = useRef(null);
  const chunks = useRef([]);
  const timer = useRef(null);
  const raf = useRef(null);
  const after = useRef("review"); // what to do when recording stops: send | review | cancel
  const levels = useRef([]);
  const length = useRef(0); // ms recorded so far

  const stopAll = () => {
    clearInterval(timer.current);
    cancelAnimationFrame(raf.current);
    rec.current?.stream.getTracks().forEach((t) => t.stop());
    if (rec.current?.ctx && rec.current.ctx.state !== "closed") rec.current.ctx.close();
  };
  useEffect(() => () => stopAll(), []);
  useEffect(() => { onActive?.(state !== "idle"); }, [state, onActive]);

  const upload = async (r) => {
    setState("uploading");
    setError("");
    try {
      if (send) await send(r.file, { ms: length.current, peaks: r.peaks });
      else onDone(await uploadMedia(r.file));
      URL.revokeObjectURL(r.url);
      setReview(null);
      setState("idle");
    } catch (e) {
      setError(e.message);
      setState("review");
    }
  };

  const start = async () => {
    setError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // AAC in MP4 plays in every browser, which matters when the server can't convert it.
      const type = ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
      const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      // live level meter for the waveform
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      levels.current = [];
      let last = 0;
      const tick = (now) => {
        if (now - last > 90) {
          last = now;
          an.getByteTimeDomainData(buf);
          let peak = 0;
          for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
          levels.current.push(Math.max(0.08, Math.min(1, peak / 64)));
          setBars(levels.current.slice(-40));
        }
        raf.current = requestAnimationFrame(tick);
      };
      raf.current = requestAnimationFrame(tick);
      r.ctx = ctx;
      chunks.current = [];
      r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      r.onstop = () => {
        stopAll();
        const what = after.current;
        if (what === "cancel") return;
        const blob = new Blob(chunks.current, { type: r.mimeType || "audio/webm" });
        const ext = (r.mimeType || "").includes("mp4") ? "m4a" : (r.mimeType || "").includes("ogg") ? "ogg" : "webm";
        const file = new File([blob], `voice.${ext}`, { type: blob.type.split(";")[0] });
        // squeeze the recorded levels into 36 bars for the review player
        const all = levels.current;
        const peaks = Array.from({ length: 36 }, (_, i) => {
          const a = Math.floor((i * all.length) / 36);
          const b = Math.max(a + 1, Math.floor(((i + 1) * all.length) / 36));
          return Math.max(0.08, ...all.slice(a, b));
        });
        // Kept while it uploads too, so a failed send can be tried again.
        const recorded = { url: URL.createObjectURL(blob), file, peaks: peaks.map((p) => Math.round(p * 100) / 100) };
        setReview(recorded);
        if (what === "send") upload(recorded);
        else setState("review");
      };
      rec.current = r;
      after.current = "review";
      r.start(250);
      setState("recording");
      const t0 = Date.now();
      setMs(0);
      timer.current = setInterval(() => {
        const el = Date.now() - t0;
        length.current = el;
        setMs(el);
        if (el >= maxMs) r.stop();
      }, 200);
    } catch {
      setError(tr("Allow microphone access to record"));
    }
  };

  const finish = (what) => {
    after.current = what;
    if (rec.current?.state === "recording") rec.current.stop();
  };
  const discard = () => {
    if (state === "recording") finish("cancel");
    if (review) URL.revokeObjectURL(review.url);
    setReview(null);
    setBars([]);
    setState("idle");
    onCancel?.();
  };

  if (state === "idle") {
    return (
      <div className="recorder">
        <button type="button" className="icon-btn" onClick={start} aria-label={tr("Record a voice message")} title={tr("Record a voice message")}><Icon name="mic" /></button>
        {error && <span role="alert" className="error small">{error}</span>}
      </div>
    );
  }
  return (
    <div className="recorder active">
      <button type="button" className="icon-btn" onClick={discard} aria-label={tr("Delete recording")} title={tr("Delete")}><Icon name="trash" size={20} /></button>
      {state === "recording" && (
        <>
          <span className="rec-dot" aria-hidden="true" />
          <span className="rec-time">{duration(ms)}</span>
          <div className="wave live">{bars.map((b, i) => <span key={i} className="on" style={{ height: `${Math.round(b * 100)}%` }} />)}</div>
          <button type="button" className="icon-btn rec-stop" onClick={() => finish("review")} aria-label={tr("Stop and listen")} title={tr("Stop and listen")}><span className="stop-square" /></button>
        </>
      )}
      {(state === "review" || state === "uploading") && review && <ReviewPlayer review={review} ms={ms} />}
      <button type="button" className="send-round" disabled={state === "uploading"} onClick={() => (state === "recording" ? finish("send") : upload(review))} aria-label={tr("Send voice message")}>
        {state === "uploading" ? <span className="spinner" /> : <Icon name="send" size={18} />}
      </button>
      {error && <span role="alert" className="error small">{error}</span>}
    </div>
  );
}

function ReviewPlayer({ review, ms }) {
  const a = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  return (
    <div className="voice review">
      <audio ref={a} src={review.url} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setT(0); }} onTimeUpdate={(e) => setT(e.currentTarget.currentTime * 1000)} />
      <button type="button" className="voice-play" onClick={() => (a.current.paused ? a.current.play() : a.current.pause())} aria-label={playing ? tr("Pause") : tr("Listen back")}>
        <Icon name={playing ? "pause" : "play"} size={16} />
      </button>
      <div className="wave">{review.peaks.map((p, i) => <span key={i} className={i / review.peaks.length < t / (ms || 1) ? "on" : ""} style={{ height: `${Math.round(p * 100)}%` }} />)}</div>
      <span className="voice-time">{duration(playing || t ? t : ms)}</span>
    </div>
  );
}

/** A file button that uploads the chosen photo or video and reports progress. */
export function UploadButton({ accept, onUploaded, label, title, className = "btn small" }) {
  const ref = useRef(null);
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const pick = async (file) => {
    if (!file) return;
    ref.current.value = "";
    setError("");
    const problem = await checkFile(file, { kinds: (accept || "image/*,video/*").includes("video") ? ["image", "video"] : ["image"] });
    if (problem) return setError(problem);
    setState({ phase: "preparing", progress: 0 });
    try {
      onUploaded(await upload(file, { onUpdate: setState }));
    } catch (e) {
      setError(e.message);
    } finally {
      setState(null);
    }
  };
  return (
    <>
      <input ref={ref} type="file" accept={accept} hidden onChange={(e) => pick(e.target.files[0])} />
      <button type="button" className={className} disabled={state !== null} onClick={() => ref.current.click()} aria-label={title} title={state ? describe(state) : title}>
        {state !== null ? (state.phase === "uploading" && state.progress < 1 ? `${Math.round(state.progress * 100)}%` : "…") : label}
      </button>
      {error && <span role="alert" className="error small">{error}</span>}
    </>
  );
}
