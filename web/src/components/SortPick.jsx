import { tr } from "../lib/tr";

/** Two or three orders to choose from, side by side. options: [[value, label]] */
export default function SortPick({ value, options, onChange }) {
  return (
    <div className="sort-pick" role="group" aria-label={tr("Order")}>
      {options.map(([k, label]) => (
        <button key={k} type="button" aria-pressed={value === k} className={value === k ? "on" : ""} onClick={() => onChange(k)}>{label}</button>
      ))}
    </div>
  );
}
