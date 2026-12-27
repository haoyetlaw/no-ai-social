import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { duration } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { useDialog } from "../lib/layers";
import Icon from "./Icon";
import { ask } from "./Dialogs";
import { toast } from "./PostCard";
import { isNative, saveFile } from "../lib/native";
import { tr } from "../lib/tr";

const EmojiPickerLib = lazy(() => import("emoji-picker-react"));

/** Every emoji, searchable, with skin tones. Uses the device's own emoji font, so nothing loads from outside. */
export function EmojiPanel({ onPick, onClose }) {
  const dark = typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  return (
    <div className="chat-panel emoji-panel">
      <div className="chat-panel-head">
        <b>{tr("Emoji")}</b>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={18} /></button>
      </div>
      <Suspense fallback={<p className="muted small pad">{tr("Loading emoji…")}</p>}>
        <EmojiPickerLib
          onEmojiClick={(e) => onPick(e.emoji)}
          emojiStyle="native"
          theme={dark ? "dark" : "light"}
          width="100%"
          height={360}
          lazyLoadEmojis
          previewConfig={{ showPreview: false }}
          searchPlaceholder={tr("Search emoji")}
        />
      </Suspense>
    </div>
  );
}

/** Stickers (yours and everyone's) and GIFs, behind one button. */
export function MediaPanel({ onGif, onSticker, onClose }) {
  const [tab, setTab] = useState("stickers");
  return (
    <div className="chat-panel media-panel">
      <div className="chat-panel-head">
        <div className="seg" role="tablist" aria-label={tr("Kind")}>
          <button type="button" role="tab" aria-selected={tab === "stickers"} className={tab === "stickers" ? "on" : ""} onClick={() => setTab("stickers")}>{tr("Stickers")}</button>
          <button type="button" role="tab" aria-selected={tab === "gifs"} className={tab === "gifs" ? "on" : ""} onClick={() => setTab("gifs")}>{tr("GIFs")}</button>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={18} /></button>
      </div>
      {tab === "stickers" ? <Stickers onPick={onSticker} /> : <Gifs onPick={onGif} />}
    </div>
  );
}

function Gifs({ onPick }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState(null);
  const [source, setSource] = useState("");
  const term = useDebounced(q, 300);
  useEffect(() => {
    let live = true;
    api(`/gifs/search?q=${encodeURIComponent(term)}`)
      .then((r) => live && (setItems(r.items), setSource(r.source)))
      .catch(() => live && setItems([]));
    return () => { live = false; };
  }, [term]);
  return (
    <>
      <div className="panel-search"><Icon name="search" size={16} /><input autoFocus placeholder={tr("Search GIFs")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="panel-grid gifs">
        {items?.map((g) => (
          <button type="button" key={g.url} className="panel-tile" onClick={() => onPick(g.url)} title={g.title}>
            <img src={g.preview} alt={g.title} loading="lazy" />
          </button>
        ))}
        {items?.length === 0 && <p className="muted small pad">{tr("No GIFs found.")}</p>}
      </div>
      {source === "samples" && <p className="muted tiny pad">{tr("Sample GIFs. Add a GIPHY key to search all GIFs.")}</p>}
      {source === "giphy" && <p className="muted tiny pad">{tr("Powered by GIPHY")}</p>}
    </>
  );
}

function Stickers({ onPick }) {
  const [scope, setScope] = useState("mine");
  const [q, setQ] = useState("");
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const term = useDebounced(q, 300);
  const load = () => api(`/stickers?scope=${scope}&q=${encodeURIComponent(term)}`).then(setItems).catch(() => setItems([]));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setItems(null); load(); }, [scope, term]);

  const make = async (file) => {
    if (!file) return;
    setBusy(true);
    const form = new FormData();
    form.append("file", file);
    form.append("name", file.name.replace(/\.[^.]+$/, "").slice(0, 40));
    try {
      const st = await api("/stickers", { method: "POST", form });
      toast(tr("Sticker made. Everyone can use it now."));
      if (scope === "mine") setItems((l) => [st, ...(l || [])]);
      else setScope("mine");
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
      fileRef.current.value = "";
    }
  };
  const keep = async (st) => {
    try {
      if (st.saved) await api(`/stickers/${st.id}/save`, { method: "DELETE" });
      else await api(`/stickers/${st.id}/save`, { method: "POST" });
      setItems((l) => (scope === "mine" && st.saved ? l.filter((x) => x.id !== st.id) : l.map((x) => (x.id === st.id ? { ...x, saved: !x.saved } : x))));
      toast(st.saved ? tr("Removed from your stickers") : tr("Added to your stickers"));
    } catch (e) {
      toast(e.message);
    }
  };
  const remove = async (st) => {
    if (!(await ask(tr("Delete this sticker?"), { body: tr("It disappears for everyone who kept it. Messages already sent keep it."), confirm: tr("Delete"), danger: true }))) return;
    try {
      await api(`/stickers/${st.id}`, { method: "DELETE" });
      setItems((l) => l.filter((x) => x.id !== st.id));
    } catch (e) {
      toast(e.message);
    }
  };

  return (
    <>
      <div className="panel-sub">
        <div className="seg small">
          <button type="button" aria-pressed={scope === "mine"} className={scope === "mine" ? "on" : ""} onClick={() => setScope("mine")}>{tr("Yours")}</button>
          <button type="button" aria-pressed={scope === "all"} className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>{tr("Everyone's")}</button>
        </div>
        <div className="panel-search grow"><Icon name="search" size={16} /><input placeholder={tr("Search stickers or @maker")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      </div>
      <input ref={fileRef} type="file" accept="image/png,image/webp,image/gif,image/jpeg" hidden onChange={(e) => make(e.target.files[0])} />
      <div className="panel-grid stickers">
        <button type="button" className="panel-tile make" disabled={busy} onClick={() => fileRef.current.click()}>
          <Icon name="plus" size={22} />
          <span>{busy ? tr("Making…") : tr("Make a sticker")}</span>
        </button>
        {items?.map((st) => (
          <div key={st.id} className="panel-tile sticker-tile">
            <button type="button" className="sticker-send" onClick={() => onPick(st)} title={tr("{name} by @{owner}", { name: st.name || tr("Sticker"), owner: st.owner })}>
              <img src={st.url} alt={st.name || tr("Sticker")} loading="lazy" />
            </button>
            {st.mine ? (
              <button type="button" className="tile-corner" aria-label={tr("Delete sticker")} title={tr("Delete")} onClick={() => remove(st)}><Icon name="trash" size={13} /></button>
            ) : (
              <button type="button" className={st.saved ? "tile-corner on" : "tile-corner"} aria-label={st.saved ? tr("Remove from yours") : tr("Keep this sticker")} title={st.saved ? tr("Remove from yours") : tr("Keep")} onClick={() => keep(st)}>
                <Icon name={st.saved ? "check" : "plus"} size={13} />
              </button>
            )}
          </div>
        ))}
      </div>
      {items?.length === 0 && (
        <p className="muted small pad">{scope === "mine" ? tr("Make a sticker from any picture (PNGs with see-through backgrounds look best), or keep ones from Everyone's.") : tr("No stickers yet. Be the first to make one.")}</p>
      )}
    </>
  );
}

/* ---------- voice messages ---------- */

const peaksCache = new Map();

/** Reads the clip once and turns it into bar heights between 0.08 and 1. */
async function peaksFor(src, bars) {
  const key = `${src}#${bars}`;
  if (peaksCache.has(key)) return peaksCache.get(key);
  const job = (async () => {
    const buf = await (await fetch(src)).arrayBuffer();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const audio = await ctx.decodeAudioData(buf);
    ctx.close?.();
    const data = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / bars));
    const out = [];
    for (let i = 0; i < bars; i++) {
      let sum = 0;
      for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 16) sum += Math.abs(data[j]);
      out.push(sum / (step / 16));
    }
    const max = Math.max(...out, 0.0001);
    return out.map((v) => Math.max(0.08, v / max));
  })().catch(() => Array.from({ length: bars }, (_, i) => 0.25 + 0.5 * Math.abs(Math.sin(i * 1.7))));
  peaksCache.set(key, job);
  return job;
}

export function Waveform({ peaks, progress = 0, onSeek }) {
  return (
    <div
      className="wave"
      {...(onSeek ? { role: "slider", tabIndex: 0, "aria-label": tr("Seek"), "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(progress * 100), "aria-valuetext": `${Math.round(progress * 100)}%` } : { "aria-hidden": true })}
      onKeyDown={(e) => {
        const to = onSeek && { ArrowRight: progress + 0.1, ArrowLeft: progress - 0.1, Home: 0, End: 1 }[e.key];
        if (typeof to !== "number") return;
        e.preventDefault();
        onSeek(Math.min(1, Math.max(0, to)));
      }}
      onClick={(e) => {
        if (!onSeek) return;
        const r = e.currentTarget.getBoundingClientRect();
        onSeek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
      }}
    >
      {peaks.map((p, i) => (
        <span key={i} className={i / peaks.length < progress ? "on" : ""} style={{ height: `${Math.round(p * 100)}%` }} />
      ))}
    </div>
  );
}

const SPEEDS = [1, 1.5, 2];

/** A voice message: play, a waveform you can tap to seek, time, and speed. */
export function VoicePlayer({ src, durationMs, peaks: known }) {
  const audio = useRef(null);
  const [peaks, setPeaks] = useState(() => known || Array.from({ length: 36 }, () => 0.15));
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const [speed, setSpeed] = useState(1);
  useEffect(() => {
    if (known || !src) return;
    let live = true;
    peaksFor(src, 36).then((p) => live && setPeaks(p));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);
  const total = (audio.current?.duration && isFinite(audio.current.duration) ? audio.current.duration * 1000 : durationMs) || 1;
  const toggle = () => {
    const a = audio.current;
    if (a.paused) {
      document.querySelectorAll("audio.voice-el").forEach((x) => x !== a && x.pause());
      a.play();
    } else a.pause();
  };
  return (
    <div className="voice">
      <audio
        ref={audio}
        className="voice-el"
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setT(0); }}
        onTimeUpdate={(e) => setT(e.currentTarget.currentTime * 1000)}
      />
      <button type="button" className="voice-play" onClick={toggle} disabled={!src} aria-label={playing ? tr("Pause") : tr("Play voice message")}>
        <Icon name={playing ? "pause" : "play"} size={16} />
      </button>
      <Waveform peaks={peaks} progress={t / total} onSeek={(f) => { if (!src) return; audio.current.currentTime = (f * total) / 1000; setT(f * total); }} />
      <span className="voice-time">{duration(playing || t ? t : total)}</span>
      <button
        type="button"
        className="voice-speed"
        onClick={() => {
          const n = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
          setSpeed(n);
          audio.current.playbackRate = n;
        }}
        aria-label={tr("Playback speed, {speed}×", { speed })}
      >
        {speed}×
      </button>
    </div>
  );
}

/* ---------- full-screen media ---------- */

const EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };

export async function download(url, name) {
  try {
    // A blob: address is a chat attachment that was already decrypted here.
    const blob = await (await fetch(url)).blob();
    const saved = await saveFile(blob, name || url.split("/").pop().split("?")[0] || "download");
    if (saved && isNative) toast(tr("Saved to your phone"));
  } catch (e) {
    toast(isNative && e?.message ? e.message : tr("Couldn't download that file"));
  }
}

/** Shows a photo, GIF or video large, with a download button. */
export function Lightbox({ src, kind = "image", type, caption, onClose }) {
  const box = useDialog(onClose);
  const [unplayable, setUnplayable] = useState(false);
  const name = type && `${kind}.${EXTENSIONS[type] || "bin"}`;
  return createPortal(
    <div className="lightbox" ref={box} tabIndex={-1} onClick={(e) => e.target === e.currentTarget && onClose()} role="dialog" aria-modal="true" aria-label={tr("Media viewer")}>
      <div className="lightbox-bar">
        <button type="button" className="lb-btn" onClick={() => download(src, name)}><Icon name="download" size={18} /> {tr("Download")}</button>
        <button type="button" className="lb-btn icon" onClick={onClose} aria-label={tr("Close")}><Icon name="close" size={20} /></button>
      </div>
      {unplayable ? (
        <p className="lightbox-note">{tr("This browser can't play this video's format. Download it to watch it in another app.")}</p>
      ) : kind === "video" ? <video src={src} controls autoPlay playsInline className="lightbox-media" onError={() => setUnplayable(true)} /> : <img src={src} alt={caption || tr("Photo")} className="lightbox-media" />}
      {caption && <div className="lightbox-caption">{caption}</div>}
    </div>,
    document.body
  );
}
