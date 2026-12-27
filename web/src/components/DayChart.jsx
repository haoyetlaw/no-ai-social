import { useState } from "react";
import { count, locale, tr, trn } from "../lib/tr";

/** A day like "2027-01-05". Days are counted in UTC, so they're also named in it. */
export const dayText = (day, style = { day: "numeric", month: "short" }) => new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { ...style, timeZone: "UTC" });

/** Views for each day, as bars. The same numbers are there as a table. */
export default function DayChart({ days }) {
  const [on, setOn] = useState(null);
  const [table, setTable] = useState(false);
  const max = Math.max(...days.map((d) => d.views));
  // A top line whose half is a whole number too.
  const step = 10 ** Math.max(0, Math.floor(Math.log10(max || 1)));
  const top = max <= 4 ? 4 : max <= 10 ? Math.ceil(max / 2) * 2 : Math.ceil(max / step) * step;
  const middle = Math.floor((days.length - 1) / 2);
  const named = days.length < 3 ? days.map((_, i) => i) : [0, middle, days.length - 1];
  return (
    <figure className="chart day-chart">
      <figcaption className="row">
        <b className="grow">{tr("Views each day")}</b>
        <button className="btn link tiny" onClick={() => setTable(!table)}>{table ? tr("Show chart") : tr("Show table")}</button>
      </figcaption>
      {table ? (
        <div className="day-table" tabIndex={0} role="group" aria-label={tr("Views each day")}>
          <table className="data-table full">
            <thead><tr><th>{tr("Day")}</th><th>{tr("Views")}</th></tr></thead>
            <tbody>{[...days].reverse().map((d) => <tr key={d.day}><td>{dayText(d.day)}</td><td>{d.views.toLocaleString(locale)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div className="day-plot" role="img" aria-label={tr("Views each day, {total} in all. Show table lists them.", { total: days.reduce((n, d) => n + d.views, 0).toLocaleString(locale) })}>
          <div className="day-scale" aria-hidden="true"><span>{count(top)}</span><span>{count(top / 2)}</span><span>0</span></div>
          <div className="day-area" onPointerLeave={() => setOn(null)}>
            <div className="day-bars">
              {days.map((d, i) => (
                <div key={d.day} className={on === i ? "day-slot on" : "day-slot"} onPointerEnter={() => setOn(i)} onPointerDown={() => setOn(i)}>
                  <span style={{ height: `${(d.views / top) * 100}%` }} />
                </div>
              ))}
            </div>
            <div className="day-names" aria-hidden="true">{named.map((i) => <span key={i}>{dayText(days[i].day)}</span>)}</div>
            {on !== null && (
              <div className="tooltip" style={{ left: `${Math.min(86, Math.max(14, ((on + 0.5) / days.length) * 100))}%` }}>
                <div className="tiny muted">{dayText(days[on].day, { weekday: "short", day: "numeric", month: "short" })}</div>
                <b>{trn(days[on].views, "{n} view", "{n} views")}</b>
              </div>
            )}
          </div>
        </div>
      )}
    </figure>
  );
}

export function NumberTile({ label, value }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className="tile-value">{typeof value === "number" ? count(value) : value}</div>
    </div>
  );
}
