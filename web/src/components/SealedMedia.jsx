import { useEffect, useRef, useState } from "react";
import { duration } from "../lib/format";
import { usesLess } from "../lib/data";
import { isOpen, openFile } from "../lib/sealedFiles";
import { formatBytes } from "../lib/upload";
import { tr } from "../lib/tr";
import { Lightbox, VoicePlayer } from "./Chat";
import Icon from "./Icon";

/**
 * A decrypted file as a blob: address that's released when the message leaves the screen.
 * `auto` opens it right away; otherwise call start() (videos wait for a tap).
 */
function useSealedFile(m, auto) {
  const [on, setOn] = useState(auto);
  const [state, setState] = useState({ url: null, error: "", progress: 0 });
  const [attempt, setAttempt] = useState(0);
  const src = m.attachment_url;
  useEffect(() => {
    if (!on || !src || !m.media) return;
    let url = null;
    let gone = false;
    setState({ url: null, error: "", progress: 0 });
    openFile(m, (progress) => !gone && setState((s) => ({ ...s, progress })))
      .then((blob) => {
        if (gone) return;
        url = URL.createObjectURL(blob);
        setState({ url, error: "", progress: 1 });
      })
      .catch((e) => !gone && setState({ url: null, error: e.message || tr("Couldn't open this file"), progress: 0 }));
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
    // The message's file never changes; only its address says which file it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, src, attempt]);
  return { ...state, on, start: () => (state.error ? setAttempt((n) => n + 1) : setOn(true)) };
}

/** Above this, a photo waits for a tap when the app uses less data. */
const SMALL = 100 * 1024;

/** An encrypted photo or voice message is downloaded once it's nearly on screen, not with the chat. */
function useSeenFile(m, waits = false) {
  const ref = useRef(null);
  const [tap] = useState(() => waits && usesLess() && (m.media?.size || 0) > SMALL && !isOpen(m));
  const file = useSealedFile(m, isOpen(m));
  const { on, start } = file;
  const go = useRef(start);
  go.current = start;
  useEffect(() => {
    if (on || tap || !ref.current) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && go.current(), { rootMargin: "400px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [on, tap]);
  return { ...file, ref, tap };
}

const cover = (media) => (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(media?.cover || "") ? media.cover : undefined);

/** The size it will have, so the chat doesn't jump when the file opens. */
function box(media) {
  const w = Number(media?.w) || 4;
  const h = Number(media?.h) || 3;
  const scale = Math.min(1, 260 / w, 320 / h);
  return { width: Math.max(80, Math.round(w * scale)), aspectRatio: `${w} / ${h}`, maxHeight: 320 };
}

function Failed({ error, onRetry }) {
  return (
    <span className="sealed-failed small">
      <Icon name="e2ee" size={16} /> {error} <button type="button" className="linkish" onClick={onRetry}>{tr("Try again")}</button>
    </span>
  );
}

/** An encrypted photo in a chat bubble. */
export function SealedPhoto({ m, caption }) {
  const file = useSeenFile(m, true);
  const [open, setOpen] = useState(false);
  if (file.error) return <Failed error={file.error} onRetry={file.start} />;
  const waits = file.tap && !file.on;
  return (
    <>
      <button type="button" ref={file.ref} className="media-open" onClick={() => (file.url ? setOpen(true) : file.start())} aria-label={waits ? tr("Load photo, {size}", { size: formatBytes(m.media.size) }) : tr("Open photo")} aria-busy={!file.url && !waits}>
        {file.url ? <img src={file.url} alt="" className="msg-img" style={box(m.media)} /> : <span className={waits ? "msg-img sealed-wait" : "msg-img skeleton sealed-wait"} style={box(m.media)} />}
        {waits && <span className="media-play"><Icon name="download" size={22} /></span>}
        {waits && <span className="media-len">{formatBytes(m.media.size)}</span>}
      </button>
      {open && <Lightbox src={file.url} type={m.media.type} caption={caption} onClose={() => setOpen(false)} />}
    </>
  );
}

/** An encrypted video: its cover until you tap it, because it has to download in full first. */
export function SealedVideo({ m, caption }) {
  const file = useSealedFile(m, false);
  const [open, setOpen] = useState(false);
  const { media } = m;
  if (file.error) return <Failed error={file.error} onRetry={file.start} />;
  const busy = file.on && !file.url;
  return (
    <>
      <button type="button" className="media-open" aria-label={tr("Play video")} aria-busy={busy} onClick={() => { file.start(); setOpen(true); }}>
        {cover(media) ? <img src={cover(media)} alt="" className="msg-img" style={box(media)} /> : <span className="msg-img sealed-wait" style={box(media)} />}
        <span className="media-play">{busy ? <span className="sealed-progress">{Math.round(file.progress * 100)}%</span> : <Icon name="play" size={22} />}</span>
        <span className="media-len">{media?.ms ? duration(media.ms) : ""}{!file.url && media?.size ? ` · ${formatBytes(media.size)}` : ""}</span>
      </button>
      {open && file.url && <Lightbox src={file.url} type={media.type} kind="video" caption={caption} onClose={() => setOpen(false)} />}
    </>
  );
}

/** An encrypted voice message. Its waveform came with the message. */
export function SealedVoice({ m }) {
  const file = useSeenFile(m);
  if (file.error) return <Failed error={file.error} onRetry={file.start} />;
  const peaks = Array.isArray(m.media?.peaks) ? m.media.peaks.slice(0, 60).map((p) => Math.min(1, Math.max(0.08, Number(p) || 0))) : undefined;
  return <span ref={file.ref} className="sealed-voice"><VoicePlayer src={file.url || undefined} durationMs={m.media?.ms} peaks={peaks} /></span>;
}

/** One square in "Shared photos and videos". */
export function SealedCell({ m, onOpen }) {
  const video = m.kind === "video";
  const file = useSealedFile(m, m.kind === "image");
  const [open, setOpen] = useState(false);
  const src = m.kind === "gif" ? m.attachment_url : video ? cover(m.media) : file.url;
  if (m.e2ee !== "ok") return <span className="shared-cell sealed-cell" title={m.e2eeNote}><Icon name="e2ee" size={18} /></span>;
  return (
    <>
      <button
        type="button"
        className="shared-cell"
        aria-label={video ? tr("Play video") : tr("Open photo")}
        aria-busy={video && file.on && !file.url}
        onClick={() => {
          if (m.kind === "gif") return onOpen({ url: src, kind: "gif" });
          file.start();
          setOpen(true);
        }}
      >
        {src ? <img src={src} alt="" loading="lazy" /> : <span className="skeleton sealed-fill" />}
        {video && <span className="pending-kind">{file.on && !file.url && !file.error ? <span className="tiny">{Math.round(file.progress * 100)}%</span> : <Icon name="play" size={12} />}</span>}
      </button>
      {open && file.url && <Lightbox src={file.url} type={m.media?.type} kind={video ? "video" : "image"} onClose={() => setOpen(false)} />}
    </>
  );
}
