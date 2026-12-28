import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon";
import { aiLabel, refuseGenerated } from "../lib/aiLabel";
import { useDialog } from "../lib/layers";
import { tr } from "../lib/tr";
import PhotoEditor, { Slider } from "./PhotoEditor";

export const VIDEO_ASPECTS = [
  { key: "original", label: tr("Original") },
  { key: "16:9", label: "16:9", ratio: 16 / 9 },
  { key: "9:16", label: "9:16", ratio: 9 / 16 },
  { key: "1:1", label: tr("Square"), ratio: 1 },
  { key: "4:5", label: "4:5", ratio: 4 / 5 },
];

const TABS = [
  { key: "trim", label: tr("Trim"), icon: "trim" },
  { key: "crop", label: tr("Crop"), icon: "crop" },
  { key: "cover", label: tr("Cover"), icon: "image" },
];
const MIN_MS = 1000;
const STRIP = 10;
const COVER_MAX_SIDE = 1280;

const clock = (ms) => {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
};

/** The part of the picture kept, as shares of its width and height, or null for all of it. */
export function cropRect(vw, vh, e) {
  if (!vw || !vh || (e.aspect === "original" && (e.zoom || 1) === 1)) return null;
  const a = VIDEO_ASPECTS.find((x) => x.key === e.aspect)?.ratio ?? vw / vh;
  let w = 1;
  let h = vw / a / vh;
  if (h > 1) {
    h = 1;
    w = (vh * a) / vw;
  }
  w /= e.zoom || 1;
  h /= e.zoom || 1;
  const c = e.center || { x: 0.5, y: 0.5 };
  const x = Math.min(Math.max(c.x - w / 2, 0), 1 - w);
  const y = Math.min(Math.max(c.y - h / 2, 0), 1 - h);
  const r = (v) => Math.round(v * 10000) / 10000;
  return { x: r(x), y: r(y), w: r(w), h: r(h) };
}

/** Whether an edit changes the video itself (so it has to be converted again). */
export const reshapes = (e) => !!e && (e.start > 0 || (e.end != null && e.end < e.duration - 50) || !!e.crop);

function seekTo(video, t) {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - t) < 0.01 && video.readyState >= 2) return resolve();
    const done = () => {
      video.removeEventListener("seeked", done);
      resolve();
    };
    video.addEventListener("seeked", done);
    video.currentTime = t;
    setTimeout(done, 3000);
  });
}

/** Draws the kept part of the current frame as a JPEG. */
async function grabFrame(video, crop) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  const sw = vw * c.w;
  const sh = vh * c.h;
  const k = Math.min(1, COVER_MAX_SIDE / Math.max(sw, sh));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * k);
  canvas.height = Math.round(sh * k);
  canvas.getContext("2d").drawImage(video, vw * c.x, vh * c.y, sw, sh, 0, 0, canvas.width, canvas.height);
  return new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
}

/**
 * The video editor: trim the ends, crop to a shape, and choose the cover.
 * src is the file on this device; fallback is the converted upload, for files this browser can't play.
 * Calls onSave(edit) with { start, end, duration, aspect, center, zoom, crop, cover }.
 * maxMs (shorts) is the longest the kept part may be.
 */
export default function VideoEditor({ src, fallback, initial, maxMs = null, startTab = "trim", onCancel, onSave }) {
  const [source, setSource] = useState(src);
  const [broken, setBroken] = useState(false);
  const [meta, setMeta] = useState(null); // {w, h, dur} in px and ms
  const [tab, setTab] = useState(startTab);
  const [edit, setEdit] = useState(() => ({
    start: 0,
    end: null,
    aspect: "original",
    center: { x: 0.5, y: 0.5 },
    zoom: 1,
    cover: { mode: "auto", at: 0 },
    ...(initial || {}),
  }));
  const [playing, setPlaying] = useState(false);
  const [now, setNow] = useState(0);
  const [strip, setStrip] = useState([]);
  const [box, setBox] = useState({ w: 640, h: 360 });
  const [coverFile, setCoverFile] = useState(null); // a picture waiting for its crop, and what it says about AI
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const video = useRef(null);
  const stage = useRef(null);
  const track = useRef(null);
  const drag = useRef(null);

  // A file this browser can't decode: use the converted copy once there is one.
  useEffect(() => {
    if (broken && fallback && source !== fallback) {
      setSource(fallback);
      setBroken(false);
    }
  }, [broken, fallback, source]);

  const dialog = useDialog(onCancel);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width, h: entry.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const dur = meta?.dur || 0;
  const start = Math.min(edit.start, Math.max(0, dur - MIN_MS));
  const end = edit.end == null ? dur : Math.min(edit.end, dur);
  const kept = end - start;
  const tooLong = maxMs && kept > maxMs + 50;
  const crop = meta ? cropRect(meta.w, meta.h, edit) : null;

  const onMeta = (e) => {
    const v = e.currentTarget;
    const d = Math.round(v.duration * 1000);
    setMeta({ w: v.videoWidth, h: v.videoHeight, dur: d });
    // A short picked too long starts trimmed to the limit.
    setEdit((x) => (x.end == null && maxMs && d > maxMs ? { ...x, end: x.start + maxMs } : x));
  };

  // A filmstrip under the timeline, drawn from a second copy of the video.
  useEffect(() => {
    if (!meta || !source) return;
    let live = true;
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    if (!source.startsWith("blob:")) v.crossOrigin = "anonymous";
    v.src = source;
    const h = 56;
    const w = Math.round((h * meta.w) / meta.h) || h;
    (async () => {
      await new Promise((r) => {
        v.onloadeddata = r;
        v.onerror = r;
        setTimeout(r, 5000);
      });
      const frames = [];
      for (let i = 0; i < STRIP && live; i++) {
        await seekTo(v, ((i + 0.5) / STRIP) * (meta.dur / 1000));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        try {
          c.getContext("2d").drawImage(v, 0, 0, w, h);
          frames.push(c.toDataURL("image/jpeg", 0.6));
        } catch {
          return;
        }
        if (live) setStrip([...frames]);
      }
    })();
    return () => {
      live = false;
      v.removeAttribute("src");
      v.load();
    };
  }, [meta, source]);

  // Play only the kept part, round and round.
  const onTime = () => {
    const v = video.current;
    if (!v) return;
    const t = v.currentTime * 1000;
    if (t >= end - 30 || t < start - 250) {
      v.currentTime = start / 1000;
    }
    setNow(v.currentTime * 1000);
  };
  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) {
      if (v.currentTime * 1000 < start || v.currentTime * 1000 >= end - 30) v.currentTime = start / 1000;
      v.play().catch(() => {});
    } else v.pause();
  };
  const show = useCallback((ms) => {
    const v = video.current;
    if (!v) return;
    v.pause();
    v.currentTime = ms / 1000;
    setNow(ms);
  }, []);

  // ---- timeline ----
  const msAt = (clientX) => {
    const r = track.current.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * dur;
  };
  const grab = (what) => (e) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = what;
  };
  const slide = (e) => {
    if (!drag.current || !dur) return;
    const t = Math.round(msAt(e.clientX));
    if (drag.current === "start") {
      const s = Math.min(Math.max(0, t), end - MIN_MS);
      setEdit((x) => ({ ...x, start: s }));
      show(s);
    } else if (drag.current === "end") {
      const en = Math.max(Math.min(dur, t), start + MIN_MS);
      setEdit((x) => ({ ...x, end: en }));
      show(en);
    } else if (drag.current === "head") {
      show(Math.min(Math.max(t, start), end));
    }
  };
  const release = () => (drag.current = null);
  const nudge = (which, d) => {
    if (which === "start") setEdit((x) => ({ ...x, start: Math.min(Math.max(0, start + d), end - MIN_MS) }));
    else setEdit((x) => ({ ...x, end: Math.max(Math.min(dur, end + d), start + MIN_MS) }));
  };

  // ---- crop: drag the window over the picture ----
  const shownW = meta ? Math.min(box.w - 16, ((box.h - 16) * meta.w) / meta.h) : 0;
  const shownH = meta ? (shownW * meta.h) / meta.w : 0;
  const cropNudge = (e) => {
    const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] || [];
    if (x === undefined) return;
    e.preventDefault();
    const within = (v) => Math.min(1, Math.max(0, v));
    setEdit((old) => ({ ...old, center: { x: within(crop.x + crop.w / 2 + x * 0.02), y: within(crop.y + crop.h / 2 + y * 0.02) } }));
  };
  const cropDown = (e) => {
    if (!crop) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, c: { x: crop.x + crop.w / 2, y: crop.y + crop.h / 2 } };
  };
  const cropMove = (e) => {
    const d = drag.current;
    if (!d || typeof d !== "object" || !crop) return;
    const cx = Math.min(Math.max(d.c.x + (e.clientX - d.x) / shownW, crop.w / 2), 1 - crop.w / 2);
    const cy = Math.min(Math.max(d.c.y + (e.clientY - d.y) / shownH, crop.h / 2), 1 - crop.h / 2);
    setEdit((x) => ({ ...x, center: { x: cx, y: cy } }));
  };

  // ---- cover ----
  const coverAt = Math.min(Math.max(edit.cover.at || 0, 0), kept);
  const setCover = (c) => setEdit((x) => ({ ...x, cover: { ...x.cover, ...c } }));
  useEffect(() => {
    if (tab === "cover" && edit.cover.mode === "frame" && meta) show(start + coverAt);
  }, [tab, edit.cover.mode, coverAt, start, meta, show]);
  const pickPicture = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setError("");
    try {
      // Cropping takes the label out, so it's read first.
      const label = await aiLabel(f);
      refuseGenerated(label);
      setCoverFile({ file: f, label });
    } catch (err) {
      setError(err.message);
    }
  };
  const coverRatio = crop && meta ? (crop.w * meta.w) / (crop.h * meta.h) : meta ? meta.w / meta.h : 16 / 9;

  const save = async () => {
    if (!meta) return;
    setSaving(true);
    setError("");
    try {
      let cover = { ...edit.cover, at: coverAt };
      if (cover.mode === "frame") {
        const v = video.current;
        v.pause();
        await seekTo(v, (start + coverAt) / 1000);
        const blob = await grabFrame(v, crop);
        if (!blob) throw new Error(tr("Couldn't take that frame. Try another one"));
        cover = { ...cover, label: "", blob, url: URL.createObjectURL(blob) };
      } else if (cover.mode === "auto") {
        cover = { mode: "auto", at: coverAt };
      } else if (cover.mode === "image" && !cover.blob) {
        cover = { mode: "auto", at: coverAt };
      }
      onSave({
        ...edit,
        start,
        end: end >= dur - 50 ? null : end,
        duration: dur,
        crop,
        cover,
      });
    } catch (e) {
      setError(e.message || tr("Couldn't save the edits"));
      setSaving(false);
    }
  };

  const pct = (ms) => `${dur ? (ms / dur) * 100 : 0}%`;
  const editing = tab === "crop";

  return createPortal(
    <div className="ed-backdrop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="ed video" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("Edit video")}>
        <div className="ed-head">
          <button className="btn small" onClick={onCancel}>{tr("Cancel")}</button>
          <b className="ed-title">{tr("Edit video")}</b>
          <button className="btn primary small" disabled={!meta || saving || tooLong} onClick={save}>{saving ? tr("Saving…") : tr("Done")}</button>
        </div>
        <div className="ed-main">
          <div className="ed-stage-col">
            <div className="ed-stage" ref={stage}>
              {broken && !fallback && <p className="muted small center">{tr("This browser can't play the file itself. The editor will show it as soon as it has been converted.")}</p>}
              <div className="ve-frame" style={meta ? { width: shownW, height: shownH } : { visibility: broken ? "hidden" : "visible" }}>
                <video
                  ref={video}
                  src={source}
                  crossOrigin={source && !source.startsWith("blob:") ? "anonymous" : undefined}
                  playsInline
                  muted={false}
                  preload="auto"
                  onLoadedMetadata={onMeta}
                  onError={() => setBroken(true)}
                  onTimeUpdate={onTime}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onClick={toggle}
                />
                {crop && (
                  <>
                    <div className="ve-dim" style={{ left: 0, right: 0, top: 0, height: `${crop.y * 100}%` }} />
                    <div className="ve-dim" style={{ left: 0, right: 0, bottom: 0, height: `${(1 - crop.y - crop.h) * 100}%` }} />
                    <div className="ve-dim" style={{ left: 0, top: `${crop.y * 100}%`, width: `${crop.x * 100}%`, height: `${crop.h * 100}%` }} />
                    <div className="ve-dim" style={{ right: 0, top: `${crop.y * 100}%`, width: `${(1 - crop.x - crop.w) * 100}%`, height: `${crop.h * 100}%` }} />
                  </>
                )}
                {crop && (
                  <div
                    className={editing ? "ve-crop live" : "ve-crop"}
                    style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.w * 100}%`, height: `${crop.h * 100}%` }}
                    tabIndex={editing ? 0 : undefined}
                    role={editing ? "group" : undefined}
                    aria-label={editing ? tr("The part that stays. Arrow keys move it") : undefined}
                    onKeyDown={editing ? cropNudge : undefined}
                    onPointerDown={editing ? cropDown : undefined}
                    onPointerMove={editing ? cropMove : undefined}
                    onPointerUp={release}
                    onPointerCancel={release}
                  />
                )}
              </div>
            </div>
            {meta && (
              <div className="ve-controls">
                <button className="icon-btn ve-play" onClick={toggle} aria-label={playing ? tr("Pause") : tr("Play")}>
                  <Icon name={playing ? "pause" : "play"} size={18} />
                </button>
                <span className="ve-time">{clock(Math.max(0, now - start))} / {clock(kept)}</span>
                <div className="ve-track" ref={track} onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = "head"; slide(e); }} onPointerMove={slide} onPointerUp={release} onPointerCancel={release}>
                  <div className="ve-strip">{strip.map((s, i) => <img key={i} src={s} alt="" draggable={false} />)}</div>
                  <div className="ve-out" style={{ left: 0, width: pct(start) }} />
                  <div className="ve-out" style={{ left: pct(end), right: 0 }} />
                  <div className={tooLong ? "ve-keep over" : "ve-keep"} style={{ left: pct(start), width: pct(kept) }}>
                    <span className="ve-handle left" role="slider" aria-label={tr("Start")} aria-valuemin={0} aria-valuemax={Math.round(dur)} aria-valuenow={Math.round(start)} aria-valuetext={clock(start)} tabIndex={0} onPointerDown={grab("start")} onKeyDown={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight") && nudge("start", e.key === "ArrowLeft" ? -100 : 100)} />
                    <span className="ve-handle right" role="slider" aria-label={tr("End|of a video")} aria-valuemin={0} aria-valuemax={Math.round(dur)} aria-valuenow={Math.round(end)} aria-valuetext={clock(end)} tabIndex={0} onPointerDown={grab("end")} onKeyDown={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight") && nudge("end", e.key === "ArrowLeft" ? -100 : 100)} />
                  </div>
                  {tab === "cover" && edit.cover.mode === "frame" && <div className="ve-cover-mark" style={{ left: pct(start + coverAt) }} />}
                  <div className="ve-head" style={{ left: pct(Math.min(Math.max(now, 0), dur)) }} />
                </div>
              </div>
            )}
          </div>
          <aside className="ed-side">
            <div className="ed-tabs" role="tablist" aria-label={tr("Edit")}>
              {TABS.map((t) => (
                <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? "ed-tab on" : "ed-tab"} onClick={() => setTab(t.key)}>
                  <Icon name={t.icon} size={18} /> {t.label}
                </button>
              ))}
            </div>
            <div className="ed-panel">
              {!meta && <p className="muted small">{tr("Opening the video…")}</p>}
              {meta && tab === "trim" && (
                <>
                  <p className="small">{tr("Drag the ends of the timeline to keep only the part you want.")}</p>
                  {maxMs && dur > maxMs && (
                    <p className="ve-note small">{tr("This video is {length} long and Shorts are up to {max} minutes, so it starts trimmed to the first {max}. Drag the yellow ends to pick another part.", { length: clock(dur).replace(/\.\d$/, ""), max: Math.round(maxMs / 60000) })}</p>
                  )}
                  <div className="ve-facts">
                    <div><span className="muted tiny">{tr("Starts at")}</span><b>{clock(start)}</b></div>
                    <div><span className="muted tiny">{tr("Ends at")}</span><b>{clock(end)}</b></div>
                    <div><span className="muted tiny">{tr("Length")}</span><b className={tooLong ? "error" : ""}>{clock(kept)}</b></div>
                  </div>
                  {tooLong && <p className="error small">{tr("Shorts are up to {max} minutes. Trim {extra} more.", { max: Math.round(maxMs / 60000), extra: clock(kept - maxMs) })}</p>}
                  <div className="row gap">
                    <button className="btn small" onClick={() => setEdit((x) => ({ ...x, start: Math.min(Math.round(now), end - MIN_MS) }))}>{tr("Start here")}</button>
                    <button className="btn small" onClick={() => setEdit((x) => ({ ...x, end: Math.max(Math.round(now), start + MIN_MS) }))}>{tr("End here")}</button>
                  </div>
                  {(start > 0 || end < dur) && <button className="btn link small" onClick={() => setEdit((x) => ({ ...x, start: 0, end: maxMs && dur > maxMs ? maxMs : null }))}>{tr("Keep it all")}</button>}
                </>
              )}
              {meta && tab === "crop" && (
                <>
                  <div className="ed-group">
                    <span className="ed-label">{tr("Shape")}</span>
                    <div className="chips">
                      {VIDEO_ASPECTS.map((a) => (
                        <button key={a.key} aria-pressed={edit.aspect === a.key} className={edit.aspect === a.key ? "chip on" : "chip"} onClick={() => setEdit((x) => ({ ...x, aspect: a.key }))}>
                          {a.label}
                          {maxMs && a.key === "9:16" && <span className="muted tiny"> {tr("best for Shorts")}</span>}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Slider label={tr("Zoom")} min={1} max={3} step={0.01} value={edit.zoom} reset={1} format={(v) => `${v.toFixed(1)}×`} onChange={(v) => setEdit((x) => ({ ...x, zoom: v }))} />
                  <p className="muted tiny">{crop ? tr("Drag the bright window to choose what stays in the picture.") : tr("Pick a shape or zoom in to crop.")}</p>
                  {crop && <p className="muted tiny">{tr("Result: {width} × {height}", { width: Math.round(crop.w * meta.w), height: Math.round(crop.h * meta.h) })}</p>}
                </>
              )}
              {meta && tab === "cover" && (
                <>
                  <p className="small">{tr("The cover is what people see before they press play.")}</p>
                  <div className="ve-cover-choices" role="radiogroup" aria-label={tr("Cover")}>
                    {[
                      ["auto", tr("Automatic"), tr("A frame from early in the video")],
                      ["frame", tr("Pick a frame"), tr("Choose the moment yourself")],
                      ["image", tr("Your own picture"), tr("A photo or drawing you made")],
                    ].map(([k, label, hint]) => (
                      <button key={k} role="radio" aria-checked={edit.cover.mode === k} className={edit.cover.mode === k ? "ve-cover-choice on" : "ve-cover-choice"} onClick={() => setCover({ mode: k })}>
                        <b>{label}</b>
                        <span className="muted tiny">{hint}</span>
                      </button>
                    ))}
                  </div>
                  {edit.cover.mode === "frame" && (
                    <Slider label={tr("Frame")} min={0} max={Math.max(0, kept - 40)} step={40} value={coverAt} reset={0} format={(v) => clock(v)} onChange={(v) => setCover({ at: v })} />
                  )}
                  {edit.cover.mode === "image" && (
                    <div className="ve-cover-image">
                      {edit.cover.url && edit.cover.blob ? <img src={edit.cover.url} alt={tr("Your cover")} /> : <div className="ve-cover-empty"><Icon name="coverImage" size={28} /></div>}
                      <label className="btn small">
                        {edit.cover.blob ? tr("Choose another") : tr("Choose a picture")}
                        <input type="file" accept="image/*" hidden onChange={pickPicture} />
                      </label>
                    </div>
                  )}
                </>
              )}
              {error && <p role="alert" className="error small">{error}</p>}
            </div>
            <div className="ed-foot">
              <span className="muted tiny">{tr("Cuts and framing only. Nothing here is generated.")}</span>
            </div>
          </aside>
        </div>
      </div>
      {coverFile && (
        <PhotoEditor
          file={coverFile.file}
          ratio={coverRatio}
          title={tr("Crop your cover")}
          saveLabel={tr("Use as cover")}
          onCancel={() => setCoverFile(null)}
          onSave={async (file) => {
            setCover({ mode: "image", label: coverFile.label, blob: file, url: URL.createObjectURL(file) });
            setCoverFile(null);
          }}
        />
      )}
    </div>,
    document.body
  );
}
