import { Children, cloneElement, isValidElement } from "react";

/**
 * A table on wide screens; on phones each row becomes a card with the column names beside the
 * values, so nothing scrolls sideways. `columns` are the headings, with "" for the buttons at
 * the end. Children must be <tr> elements holding <td> elements, not components that render them. The first cell is the card's title.
 */
export default function CardTable({ columns, label, empty, children }) {
  const rows = Children.toArray(children);
  return (
    <div className="table-scroll" role="region" aria-label={label} tabIndex={0}>
      {/* The roles are spelled out because laying a table out as cards makes browsers forget them. */}
      <table className="data-table full card-table" role="table">
        <thead role="rowgroup">
          <tr role="row">{columns.map((c, i) => <th key={i} role="columnheader" scope="col">{c || <span className="sr-only">Actions</span>}</th>)}</tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((row) =>
            cloneElement(row, { role: "row" }, Children.toArray(row.props.children).filter(isValidElement).map((cell, i) => {
              const full = cell.props.colSpan > 1;
              const extra = { role: "cell", "data-label": full ? undefined : columns[i] || undefined };
              if (!full && !columns[i]) extra.className = `${cell.props.className || ""} card-actions`;
              return cloneElement(cell, extra);
            }))
          )}
        </tbody>
      </table>
      {empty && <p className="muted center">{empty}</p>}
    </div>
  );
}
