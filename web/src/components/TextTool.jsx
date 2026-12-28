import { useEffect, useRef, useState } from "react";
import { COLORS, FONTS, fontsFor, LOOKS, MAX_TEXT_LENGTH, MAX_TEXTS, newText, SIZES, textBox } from "../lib/photoText";
import { tr } from "../lib/tr";
import Icon from "./Icon";
import Slider from "./Slider";

const change = (texts, id, patch) => texts.map((t) => (t.id === id ? { ...t, ...patch } : t));
const within = (v) => Math.min(1, Math.max(0, v));
/** Close to the middle counts as the middle. */
const SNAP = 0.015;
const snap = (v) => (Math.abs(v - 0.5) < SNAP ? 0.5 : v);

/** Draws again once the letters of these texts have been fetched. */
export function useFonts(texts) {
  const [, again] = useState(0);
  const key = texts.map((t) => t.font + t.text).join();
  const now = useRef(texts);
  now.current = texts;
  useEffect(() => {
    let live = true;
    fontsFor(now.current).then(() => live && again((n) => n + 1));
    return () => (live = false);
  }, [key]);
}

/**
 * Handles over the drawn texts, to pick one, drag it, or move it with the arrow keys.
 * w and h are the frame's size on the screen. They fill the element they're in.
 */
export function TextHandles({ w, h, texts, setTexts, picked, setPicked }) {
  const drag = useRef(null);
  const [dragging, setDragging] = useState(false);
  const down = (e, t) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, from: t };
    setPicked(t.id);
  };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
    if (!dragging && Math.hypot(dx, dy) < 4) return;
    setDragging(true);
    setTexts((old) => change(old, d.from.id, { x: snap(within(d.from.x + dx / w)), y: snap(within(d.from.y + dy / h)) }));
  };
  const up = (e) => {
    e.stopPropagation();
    drag.current = null;
    setDragging(false);
  };
  const key = (e, t) => {
    const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] || [];
    if (x !== undefined) setTexts((old) => change(old, t.id, { x: within(t.x + x * 0.02), y: within(t.y + y * 0.02) }));
    else if (e.key === "Delete" || e.key === "Backspace") setTexts((old) => old.filter((o) => o.id !== t.id));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const held = dragging && texts.find((t) => t.id === picked);
  return (
    <div className="tx-handles">
      {held && held.x === 0.5 && <div className="tx-middle down" />}
      {held && held.y === 0.5 && <div className="tx-middle across" />}
      {texts.map((t) => {
        const box = textBox(w, h, t);
        return (
          <button
            key={t.id}
            className={t.id === picked ? "tx-handle on" : "tx-handle"}
            style={{ left: `${t.x * 100}%`, top: `${t.y * 100}%`, width: box.w, height: box.h, transform: `translate(-50%, -50%) rotate(${t.turn}deg)` }}
            aria-label={tr("Text: {text}. Arrow keys move it", { text: t.text || tr("empty") })}
            aria-pressed={t.id === picked}
            onClick={() => setPicked(t.id)}
            onFocus={() => setPicked(t.id)}
            onKeyDown={(e) => key(e, t)}
            onPointerDown={(e) => down(e, t)}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={up}
          />
        );
      })}
    </div>
  );
}

/** The Text tab: adding a text (in `ink`), and how the picked one looks. */
export function TextPanel({ texts, setTexts, picked, setPicked, ink }) {
  const field = useRef(null);
  const t = texts.find((x) => x.id === picked);
  const add = () => {
    const made = newText(ink);
    // Not right on top of the last one.
    if (texts.length) made.y = 0.2 + ((texts.length * 0.15) % 0.7);
    setTexts((old) => [...old.filter((x) => x.text.trim()), made]);
    setPicked(made.id);
  };
  useEffect(() => {
    if (picked && !field.current?.value) field.current?.focus();
  }, [picked]);
  const set = (patch) => setTexts((old) => change(old, picked, patch));
  const adder = texts.length < MAX_TEXTS && (
    <button className="btn small" onClick={add}><Icon name="plus" size={15} stroke={2.2} /> {texts.length ? tr("Add another") : tr("Add text")}</button>
  );
  if (!t)
    return (
      <>
        <p className="small">{texts.length ? tr("Tap a text to change it, or drag it to move it.") : tr("Write something on it in your own words, then drag it where you want.")}</p>
        <div>{adder}</div>
      </>
    );
  return (
    <>
      <textarea ref={field} className="tx-field" rows={2} maxLength={MAX_TEXT_LENGTH} aria-label={tr("Your text")} placeholder={tr("Type your text…")} value={t.text} onChange={(e) => set({ text: e.target.value })} />
      <div className="tx-colors" role="group" aria-label={tr("Color")}>
        {COLORS.map((c) => (
          <button key={c.value} className={t.color === c.value ? "tx-color on" : "tx-color"} style={{ "--c": c.value }} aria-label={c.label} title={c.label} aria-pressed={t.color === c.value} onClick={() => set({ color: c.value })} />
        ))}
      </div>
      <div className="chips" role="group" aria-label={tr("Style")}>
        {LOOKS.map((l) => <button key={l.key} className={t.look === l.key ? "chip on" : "chip"} aria-pressed={t.look === l.key} onClick={() => set({ look: l.key })}>{l.label}</button>)}
      </div>
      <div className="chips" role="group" aria-label={tr("Letters")}>
        {FONTS.map((f) => <button key={f.key} className={t.font === f.key ? "chip on" : "chip"} style={{ fontFamily: f.css }} aria-pressed={t.font === f.key} onClick={() => set({ font: f.key })}>{f.label}</button>)}
      </div>
      <Slider label={tr("Size")} min={SIZES.min} max={SIZES.max} step={0.005} value={t.size} reset={0.09} format={(v) => String(Math.round(v * 100))} onChange={(size) => set({ size })} />
      <Slider label={tr("Tilt")} min={-90} max={90} step={1} value={t.turn} unit="°" onChange={(turn) => set({ turn })} />
      <div className="row gap">
        {adder}
        <button className="btn small" onClick={() => { setTexts((old) => old.filter((x) => x.id !== t.id)); setPicked(null); }}><Icon name="trash" size={15} /> {tr("Remove text")}</button>
      </div>
    </>
  );
}
