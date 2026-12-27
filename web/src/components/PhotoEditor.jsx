import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon";
import { useDialog } from "../lib/layers";
import { ADJUSTMENTS, ASPECTS, BLANK, FILTERS, clampPan, exportPhoto, geometry, isBlank, loadImage, render } from "../lib/photoEdit";
import { tr } from "../lib/tr";

const TABS = [
  { key: "crop", label: tr("Crop"), icon: "crop" },
  { key: "filters", label: tr("Filters"), icon: "filters" },
  { key: "adjust", label: tr("Adjust"), icon: "adjust" },
];

/**
 * Edit a photo before posting: crop, turn, straighten, flip, filters and light.
 * Starts from `initial` (an earlier edit of the same file) and calls onSave(file, edit).
 * With `ratio`, the crop is fixed to that shape (a video's cover). Plain darkroom tools, no AI.
 */
export default function PhotoEditor({ file, initial, ratio = null, title = tr("Edit photo"), saveLabel = tr("Done"), onCancel, onSave }) {
  const [img, setImg] = useState(null);
  const [failed, setFailed] = useState("");
  const [edit, setEdit] = useState(() => ({ ...BLANK, ...(initial || {}) }));
  const [tab, setTab] = useState("crop");
  const [comparing, setComparing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [box, setBox] = useState({ w: 600, h: 500 });
  const [src, setSrc] = useState("");
  const stage = useRef(null);
  const canvas = useRef(null);
  const drag = useRef(null);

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
  const shown = g ? Math.min(box.w - 24, ((box.h - 24) * g.fw) / g.fh) : 0; // CSS width of the preview
  useEffect(() => {
    if (!img || !canvas.current || shown <= 0) return;
    const frame = requestAnimationFrame(() => render(canvas.current, img, edit, Math.min(1600, shown * (window.devicePixelRatio || 1)), ratio));
    return () => cancelAnimationFrame(frame);
  }, [img, edit, shown, ratio]);

  const change = (patch) =>
    setEdit((e) => {
      const next = { ...e, ...patch };
      return img ? { ...next, pan: clampPan(img.naturalWidth, img.naturalHeight, next, ratio) } : next;
    });
  const setAdjust = (key, v) => setEdit((e) => ({ ...e, adjust: { ...e.adjust, [key]: v } }));

  // Small previews of each filter, on the current crop.
  const thumbs = useMemo(() => {
    if (!img) return {};
    const base = { ...edit, adjust: {}, strength: 100 };
    const out = {};
    for (const f of FILTERS) {
      const c = document.createElement("canvas");
      render(c, img, { ...base, filter: f.key }, 120, ratio);
      out[f.key] = c.toDataURL("image/jpeg", 0.8);
    }
    return out;
    // Only the framing changes these, not the light.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img, edit.aspect, edit.rotate, edit.straighten, edit.flip, edit.zoom, edit.pan, ratio]);

  const down = (e) => {
    if (!img) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, pan: edit.pan };
    setDragging(true);
  };
  const move = (e) => {
    const d = drag.current;
    if (!d || !g) return;
    const w = shown;
    const h = (shown * g.fh) / g.fw;
    change({ pan: { x: d.pan.x + (e.clientX - d.x) / w, y: d.pan.y + (e.clientY - d.y) / h } });
  };
  const up = () => {
    drag.current = null;
    setDragging(false);
  };
  /** Arrow keys move the photo inside the frame, like dragging does. */
  const nudge = (e) => {
    const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] || [];
    if (x === undefined) return;
    e.preventDefault();
    change({ pan: { x: edit.pan.x + x * 0.02, y: edit.pan.y + y * 0.02 } });
  };
  const wheel = (e) => change({ zoom: Math.min(4, Math.max(1, edit.zoom * (e.deltaY < 0 ? 1.06 : 1 / 1.06))) });

  const save = async () => {
    if (!img) return;
    setSaving(true);
    try {
      const out = isBlank(edit) && !ratio ? file : await exportPhoto(img, edit, { name: file.name || "photo.jpg", ratio, maxSide: ratio ? 1280 : 2048 });
      await onSave(out, edit);
    } catch (e) {
      setFailed(e.message);
      setSaving(false);
    }
  };

  const aspects = ratio ? [] : ASPECTS;
  const changed = !isBlank(edit);

  return createPortal(
    <div className="ed-backdrop" onMouseDown={(e) => e.stopPropagation()}>
      <div className="ed" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
        <div className="ed-head">
          <button className="btn small" onClick={onCancel}>{tr("Cancel")}</button>
          <b className="ed-title">{title}</b>
          <button className="btn primary small" disabled={!img || saving} onClick={save}>{saving ? tr("Saving…") : saveLabel}</button>
        </div>
        <div className="ed-main">
          <div className="ed-stage" ref={stage} onWheel={wheel}>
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
                onPointerDown={down}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={up}
              >
                <canvas ref={canvas} aria-hidden="true" />
                {comparing && <img className="ed-original" src={src} alt={tr("The photo before your edits")} />}
                {(tab === "crop" || dragging) && !comparing && <div className="ed-grid" aria-hidden="true" />}
              </div>
            )}
            {img && changed && (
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
            <div className="ed-tabs" role="tablist" aria-label={tr("Edit")}>
              {TABS.map((t) => (
                <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? "ed-tab on" : "ed-tab"} onClick={() => setTab(t.key)}>
                  <Icon name={t.icon} size={18} /> {t.label}
                </button>
              ))}
            </div>
            <div className="ed-panel">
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
                    <button className={edit.flip ? "btn small on" : "btn small"} aria-pressed={edit.flip} onClick={() => change({ flip: !edit.flip })}>
                      <Icon name="flip" size={16} /> {tr("Flip")}
                    </button>
                  </div>
                  <Slider label={tr("Straighten")} min={-45} max={45} step={0.5} value={edit.straighten} unit="°" onChange={(v) => change({ straighten: v })} />
                  <Slider label={tr("Zoom")} min={1} max={4} step={0.01} value={edit.zoom} format={(v) => `${v.toFixed(1)}×`} reset={1} onChange={(v) => change({ zoom: v })} />
                  <p className="muted tiny">{tr("Drag the photo to move it inside the frame, or use the arrow keys on it.")}</p>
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
              {tab === "adjust" &&
                ADJUSTMENTS.map((a) => (
                  <Slider key={a.key} label={a.label} min={a.min ?? -100} max={100} step={1} value={edit.adjust[a.key] || 0} onChange={(v) => setAdjust(a.key, v)} />
                ))}
            </div>
            <div className="ed-foot">
              {changed && <button className="btn link small" onClick={() => setEdit({ ...BLANK, aspect: ratio ? "original" : BLANK.aspect })}>{tr("Start over")}</button>}
              <span className="muted tiny">{tr("Light, color and framing only. Nothing here is generated.")}</span>
            </div>
          </aside>
        </div>
      </div>
    </div>,
    document.body
  );
}

/** A labelled slider. Double-click the label to put it back. */
export function Slider({ label, min, max, step, value, onChange, unit = "", format, reset = 0 }) {
  const shownValue = format ? format(value) : `${value > 0 && min < 0 ? "+" : ""}${Math.round(value * 10) / 10}${unit}`;
  return (
    <label className="ed-slider">
      <span className="ed-slider-head" onDoubleClick={() => onChange(reset)} title={tr("Double-click to reset")}>
        <span>{label}</span>
        <span className={value !== reset ? "ed-value on" : "ed-value"}>{shownValue}</span>
      </span>
      <input type="range" aria-label={label} aria-valuetext={shownValue} min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}
