import { tr } from "../lib/tr";
export default function Soon({ title, step }) {
  return (
    <div className="page narrow">
      <h2>{title}</h2>
      <div className="card center muted">{tr("Coming in step {step}.", { step })}</div>
    </div>
  );
}
