import { useEffect, useRef, useState } from "react";
import Modal from "./Modal";
import { aiLabel, refuseGenerated } from "../lib/aiLabel";
import { tr } from "../lib/tr";

const VIEW = 300; // size of the crop circle on screen
const OUT = 1024; // size of the saved picture

/**
 * Crop and zoom a new profile picture before it is uploaded.
 * Drag to move, use the slider, scroll wheel or pinch to zoom. Calls onSave(blob).
 */
export default function AvatarEditor({ file, onCancel, onSave }) {
  const [src, setSrc] = useState(null);
  const [img, setImg] = useState(null); // {w, h}
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState({ x: 0, y: 0 }); // image point under the middle of the circle
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState(null); // why this picture can't be used, or "" once it's checked
  const imgRef = useRef(null);
  const pointers = useRef(new Map());
  const pinch = useRef(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // Cropping takes out what the file says about AI, so it's read first.
  useEffect(() => {
    let gone = false;
    setRefused(null);
    aiLabel(file).then(refuseGenerated).then(() => gone || setRefused(""), (e) => gone || setRefused(e.message));
    return () => { gone = true; };
  }, [file]);

  const base = img ? VIEW / Math.min(img.w, img.h) : 1;
  const scale = base * zoom;

  const clamp = (c, z = zoom) => {
    if (!img) return c;
    const half = VIEW / (2 * base * z);
    return {
      x: Math.min(Math.max(c.x, half), img.w - half),
      y: Math.min(Math.max(c.y, half), img.h - half),
    };
  };
  const setZoomClamped = (z) => {
    const nz = Math.min(4, Math.max(1, z));
    setZoom(nz);
    setCenter((c) => clamp(c, nz));
  };

  const onLoad = (e) => {
    const w = e.target.naturalWidth;
    const h = e.target.naturalHeight;
    setImg({ w, h });
    setCenter({ x: w / 2, y: h / 2 });
  };

  const down = (e) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom };
    }
  };
  const move = (e) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      setZoomClamped((pinch.current.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.current.dist);
      return;
    }
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    setCenter((c) => clamp({ x: c.x - dx / scale, y: c.y - dy / scale }));
  };
  const up = (e) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };
  const wheel = (e) => setZoomClamped(zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08));

  const save = () => {
    const half = VIEW / (2 * scale);
    const canvas = document.createElement("canvas");
    canvas.width = OUT;
    canvas.height = OUT;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(imgRef.current, center.x - half, center.y - half, half * 2, half * 2, 0, 0, OUT, OUT);
    setSaving(true);
    canvas.toBlob((blob) => onSave(blob).finally(() => setSaving(false)), "image/jpeg", 0.92);
  };

  return (
    <Modal
      title={tr("Edit photo")}
      onClose={onCancel}
      footer={
        <div className="row gap">
          <button className="btn" onClick={onCancel}>{tr("Cancel")}</button>
          <span className="grow" />
          <button className="btn primary" disabled={!img || saving || refused !== ""} onClick={save}>{saving ? tr("Saving…") : tr("Save")}</button>
        </div>
      }
    >
      <div
        className="crop-stage"
        style={{ width: VIEW, height: VIEW }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onWheel={wheel}
      >
        {src && (
          <img
            ref={imgRef}
            src={src}
            alt=""
            draggable={false}
            onLoad={onLoad}
            style={{
              transform: `translate(${VIEW / 2 - center.x * scale}px, ${VIEW / 2 - center.y * scale}px) scale(${scale})`,
              visibility: img ? "visible" : "hidden",
            }}
          />
        )}
        <div className="crop-mask" />
      </div>
      <label className="zoom-row">
        <span className="muted small">{tr("Zoom")}</span>
        <input type="range" min="1" max="4" step="0.01" value={zoom} onChange={(e) => setZoomClamped(Number(e.target.value))} />
      </label>
      <p className="muted small center">{tr("Drag to move. Scroll or pinch to zoom.")}</p>
      {refused && <p role="alert" className="error small">{refused}</p>}
    </Modal>
  );
}
