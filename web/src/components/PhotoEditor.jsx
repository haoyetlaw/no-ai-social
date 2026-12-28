import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon";
import Slider from "./Slider";
import { TextHandles, TextPanel, useFonts } from "./TextTool";
import { useDialog } from "../lib/layers";
import { ADJUSTMENTS, ASPECTS, BLANK, FILTERS, clampPan, exportPhoto, geometry, isBlank, loadImage, mirrored, render, smaller } from "../lib/photoEdit";
import { against, newText, written } from "../lib/photoText";
import { PAPERS } from "../lib/storyCard";
import { useUndo } from "../lib/useUndo";
import { tr } from "../lib/tr";

const TABS = [
  { key: "crop", label: tr("Crop"), icon: "crop" },
  { key: "filters", label: tr("Filters"), icon: "filters" },
  { key: "adjust", label: tr("Adjust"), icon: "adjust" },
  { key: "text", label: tr("Text"), icon: "text" },
];
const TOUCH = window.matchMedia("(pointer: coarse)").matches;
const MAX_ZOOM = 4;
/** While something moves, the preview is drawn this wide at most, from a copy this long. */
const QUICK_WIDTH = 640;
const QUICK_SIDE = 1600;

/**
 * Edit a photo before posting: crop, turn, straighten, flip, filters and light.
 * Starts from `initial` (an earlier edit of the same file) and calls onSave(file, edit).
 * With `others` (how many more photos the post has) it offers to give them the same look: then the
 * third thing onSave gets is true.
 * With `paper`, the photo is a plain background of that color with words on it: there is only text to
 * edit, and onPaper(color) asks for another background (as a new `file`).
 * With `ratio`, the crop is fixed to that shape (a video's cover). Plain darkroom tools, no AI.
 */
export default function PhotoEditor({ file, initial, ratio = null, title = tr("Edit photo"), saveLabel = tr("Done"), startTab = "crop", others = 0, paper = null, onPaper, onCancel, onSave }) {
  const [img, setImg] = useState(null);
  const [failed, setFailed] = useState("");
  const [edit, setEdit] = useState(() => ({ ...BLANK, ...(paper && { texts: [newText(against(paper))] }), ...(initial || {}) }));
  const [tab, setTab] = useState(paper ? "text" : startTab);
  const [pickedText, setPickedText] = useState(paper ? edit.texts[0]?.id : null);
  const [forAll, setForAll] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [box, setBox] = useState({ w: 600, h: 500 });
  const [src, setSrc] = useState("");
  const stage = useRef(null);
  const canvas = useRef(null);
  const fingers = useRef(new Map()); // the fingers (or mouse) on the photo

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    let live = true;
    loadImage(url).then((i) => live && setImg(i)).catch((e) => live && setFailed(e.message));
    return () => {
      live = false;
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // Escape closes the editor only (not the composer behind it).
  const dialog = useDialog(onCancel);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width, h: entry.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const g = img ? geometry(img.naturalWidth, img.naturalHeight, edit, ratio) : null;
  const quick = useMemo(() => img && smaller(img, QUICK_SIDE), [img]);
  const { undo, canUndo, onKeyDown: undoKey } = useUndo(edit, setEdit);
  useFonts(edit.texts);
  const shown = g ? Math.min(box.w - 24, ((box.h - 24) * g.fw) / g.fh) : 0; // CSS width of the preview
  useEffect(() => {
    if (!img || !canvas.current || shown <= 0) return;
    const width = Math.min(1600, shown * (window.devicePixelRatio || 1));
    // Quick while things move, sharp as soon as they stop.
    const frame = requestAnimationFrame(() => render(canvas.current, quick, edit, Math.min(QUICK_WIDTH, width), ratio));
    const sharp = setTimeout(() => canvas.current && render(canvas.current, edit.zoom > 1.2 ? img : quick, edit, width, ratio), 160);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(sharp);
    };
  }, [img, quick, edit, shown, ratio]);

  const change = (patch) =>
    setEdit((e) => {
      const next = { ...e, ...patch };
      return img ? { ...next, pan: clampPan(img.naturalWidth, img.naturalHeight, next, ratio) } : next;
    });
  const setAdjust = (key, v) => setEdit((e) => ({ ...e, adjust: { ...e.adjust, [key]: v } }));

  // Small previews of each filter, on the current crop.
  const tiny = useMemo(() => (quick && tab === "filters" ? smaller(quick, 320) : null), [quick, tab]);
  const thumbs = useMemo(() => {
    if (!tiny) return {};
    const base = { ...edit, adjust: {}, strength: 100, texts: [] };
    const out = {};
    for (const f of FILTERS) {
      const c = document.createElement("canvas");
      render(c, tiny, { ...base, filter: f.key }, 120, ratio);
      out[f.key] = c.toDataURL("image/jpeg", 0.8);
    }
    return out;
    // Only the framing changes these, not the light.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiny, edit.aspect, edit.rotate, edit.straighten, edit.flip, edit.zoom, edit.pan, ratio]);

  // One finger moves the photo inside the frame. Two fingers zoom and move it together.
  const setTexts = useCallback((next) => setEdit((e) => ({ ...e, texts: next(e.texts) })), []);
  const grip = () => {
    const at = [...fingers.current.values()];
    const x = at.reduce((n, p) => n + p.x, 0) / at.length;
    const y = at.reduce((n, p) => n + p.y, 0) / at.length;
    return { x, y, apart: at.length > 1 ? Math.hypot(at[0].x - at[1].x, at[0].y - at[1].y) : 0 };
  };
  /** Zooms by `by` around a place on the screen, and moves the photo by dx, dy pixels. */
  const zoomAt = (x, y, by, dx = 0, dy = 0) => {
    const r = canvas.current.getBoundingClientRect();
    const [mx, my] = [(x - r.left) / r.width - 0.5, (y - r.top) / r.height - 0.5];
    const [ox, oy] = [mx - dx / r.width, my - dy / r.height];
    setEdit((e) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(1, e.zoom * by));
      const k = zoom / e.zoom;
      const next = { ...e, zoom, pan: { x: mx - (ox - e.pan.x) * k, y: my - (oy - e.pan.y) * k } };
      return { ...next, pan: clampPan(img.naturalWidth, img.naturalHeight, next, ratio) };
    });
  };
  const down = (e) => {
    if (!img || e.target.closest("button")) return;
    if (tab === "text") return setPickedText(null);
    e.currentTarget.setPointerCapture(e.pointerId);
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setDragging(true);
  };
  const move = (e) => {
    if (!fingers.current.has(e.pointerId)) return;
    const was = grip();
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const is = grip();
    zoomAt(is.x, is.y, was.apart > 20 && is.apart > 20 ? is.apart / was.apart : 1, is.x - was.x, is.y - was.y);
  };
  const up = (e) => {
    fingers.current.delete(e.pointerId);
    setDragging(fingers.current.size > 0);
  };
  /** Arrow keys move the photo inside the frame, like dragging does. */
  const nudge = (e) => {
    const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] || [];
    if (x === undefined) return;
    e.preventDefault();
    change({ pan: { x: edit.pan.x + x * 0.02, y: edit.pan.y + y * 0.02 } });
  };
  const wheel = (e) => img && e.deltaY && zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.06 : 1 / 1.06);

  const save = async () => {
    if (!img) return;
    setSaving(true);
    try {
      const done = { ...edit, texts: written(edit.texts) };
      const out = isBlank(done) && !ratio ? file : await exportPhoto(img, done, { name: file.name || "photo.jpg", ratio, maxSide: ratio ? 1280 : 2048 });
      await onSave(out, done, others > 0 && forAll);
    } catch (e) {
      setFailed(e.message);
      setSaving(false);
    }
  };

  /** Another background. Words in the color that went with the old one get the one that fits this one. */
  const setPaper = (color) => {
    const [was, is] = [against(paper), against(color)];
    setEdit((e) => ({ ...e, texts: e.texts.map((t) => (t.color === was ? { ...t, color: is } : t)) }));
    onPaper(color);
  };
  const aspects = ratio ? [] : ASPECTS;
  const changed = !isBlank(edit);

  return createPortal(
    <div className="ed-backdrop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="ed" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} onKeyDown={undoKey}>
        <div className="ed-head">
          <button className="btn small" onClick={onCancel}>{tr("Cancel")}</button>
          <button className="icon-btn" disabled={!canUndo} onClick={undo} aria-label={tr("Undo")} title={tr("Undo")}><Icon name="undo" size={18} /></button>
          <b className="ed-title">{title}</b>
          <button className="btn primary small" disabled={!img || saving || (paper && !written(edit.texts).length)} onClick={save}>{saving ? tr("Saving…") : saveLabel}</button>
        </div>
        <div className="ed-main">
          <div className="ed-stage" ref={stage} onWheel={wheel} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
            {failed && <p role="alert" className="error small">{failed}</p>}
            {!img && !failed && <p className="muted small">{tr("Opening the photo…")}</p>}
            {img && (
              <div
                className={dragging ? "ed-canvas grabbing" : "ed-canvas"}
                style={{ width: shown, height: g ? (shown * g.fh) / g.fw : 0 }}
                tabIndex={0}
                role="group"
                aria-label={tr("Photo. Arrow keys move it inside the frame")}
                onKeyDown={nudge}
              >
                <canvas ref={canvas} aria-hidden="true" />
                {comparing && <img className="ed-original" src={src} alt={tr("The photo before your edits")} />}
                {(tab === "crop" || dragging) && !comparing && <div className="ed-grid" aria-hidden="true" />}
                {tab === "text" && !comparing && <TextHandles w={shown} h={(shown * g.fh) / g.fw} texts={edit.texts} setTexts={setTexts} picked={pickedText} setPicked={setPickedText} />}
              </div>
            )}
            {img && changed && !paper && (
              <button
                className="ed-compare"
                onPointerDown={() => setComparing(true)}
                onPointerUp={() => setComparing(false)}
                onPointerLeave={() => setComparing(false)}
                onKeyDown={(e) => e.key === " " && setComparing(true)}
                onKeyUp={() => setComparing(false)}
              >
                {tr("Hold to see the original")}
              </button>
            )}
          </div>
          <aside className="ed-side">
            {!paper && <div className="ed-tabs" role="tablist" aria-label={tr("Edit")}>
              {TABS.map((t) => (
                <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? "ed-tab on" : "ed-tab"} onClick={() => setTab(t.key)}>
                  <Icon name={t.icon} size={18} /> {t.label}
                </button>
              ))}
            </div>}
            <div className="ed-panel">
              {paper && (
                <div className="ed-group">
                  <span className="ed-label">{tr("Background")}</span>
                  <div className="tx-colors" role="group" aria-label={tr("Background")}>
                    {PAPERS.map((p) => (
                      <button key={p.value} className={paper === p.value ? "tx-color on" : "tx-color"} style={{ "--c": p.value }} aria-label={p.label} title={p.label} aria-pressed={paper === p.value} onClick={() => setPaper(p.value)} />
                    ))}
                  </div>
                </div>
              )}
              {tab === "crop" && (
                <>
                  {aspects.length > 0 && (
                    <div className="ed-group">
                      <span className="ed-label">{tr("Shape")}</span>
                      <div className="chips">
                        {aspects.map((a) => (
                          <button key={a.key} aria-pressed={edit.aspect === a.key} className={edit.aspect === a.key ? "chip on" : "chip"} onClick={() => change({ aspect: a.key, pan: { x: 0, y: 0 } })}>
                            {a.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="ed-group row gap">
                    <button className="btn small" onClick={() => change({ rotate: (edit.rotate + 270) % 360, pan: { x: 0, y: 0 } })}>
                      <Icon name="rotate" size={16} /> {tr("Rotate")}
                    </button>
                    <button className={edit.flip ? "btn small on" : "btn small"} aria-pressed={edit.flip} onClick={() => change(mirrored(edit))}>
                      <Icon name="flip" size={16} /> {tr("Flip")}
                    </button>
                  </div>
                  <Slider label={tr("Straighten")} min={-45} max={45} step={0.5} value={edit.straighten} unit="°" onChange={(v) => change({ straighten: v })} />
                  <Slider label={tr("Zoom")} min={1} max={MAX_ZOOM} step={0.01} value={edit.zoom} format={(v) => `${v.toFixed(1)}×`} reset={1} onChange={(v) => change({ zoom: v })} />
                  <p className="muted tiny">{TOUCH ? tr("Drag the photo to move it. Pinch with two fingers to zoom.") : tr("Drag the photo to move it inside the frame, or use the arrow keys on it.")}</p>
                </>
              )}
              {tab === "filters" && (
                <>
                  <div className="ed-filters">
                    {FILTERS.map((f) => (
                      <button key={f.key} aria-pressed={edit.filter === f.key} className={edit.filter === f.key ? "ed-filter on" : "ed-filter"} onClick={() => setEdit((e) => ({ ...e, filter: f.key, strength: 100 }))}>
                        {thumbs[f.key] ? <img src={thumbs[f.key]} alt="" /> : <span className="ed-filter-blank" />}
                        <span>{f.label}</span>
                      </button>
                    ))}
                  </div>
                  {edit.filter !== "none" && (
                    <Slider label={tr("Strength")} min={0} max={100} step={1} value={edit.strength} reset={100} unit="%" onChange={(v) => setEdit((e) => ({ ...e, strength: v }))} />
                  )}
                </>
              )}
              {tab === "text" && <TextPanel texts={edit.texts} setTexts={setTexts} picked={pickedText} setPicked={setPickedText} ink={paper ? against(paper) : undefined} />}
              {tab === "adjust" &&
                ADJUSTMENTS.map((a) => (
                  <Slider key={a.key} label={a.label} min={a.min ?? -100} max={100} step={1} value={edit.adjust[a.key] || 0} onChange={(v) => setAdjust(a.key, v)} />
                ))}
            </div>
            {others > 0 && tab !== "text" && (
              <label className="ed-all row gap small check"><input type="checkbox" checked={forAll} onChange={(e) => setForAll(e.target.checked)} /> {tr("Use this shape, filter and light on all photos")}</label>
            )}
            <div className="ed-foot">
              {changed && !paper && <button className="btn link small" onClick={() => setEdit({ ...BLANK, aspect: ratio ? "original" : BLANK.aspect })}>{tr("Start over")}</button>}
              <span className="muted tiny">{paper ? tr("Your own words. Nothing here is generated.") : tr("Light, color, framing and your own words. Nothing here is generated.")}</span>
            </div>
          </aside>
        </div>
      </div>
    </div>,
    document.body
  );
}
