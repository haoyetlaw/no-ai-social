import { tr } from "../lib/tr";

/** A labelled slider. Double-click the label to put it back. */
export default function Slider({ label, min, max, step, value, onChange, unit = "", format, reset = 0 }) {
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
