export default function Soon({ title, step }) {
  return (
    <div className="page narrow">
      <h2>{title}</h2>
      <div className="card center muted">Coming in step {step}.</div>
    </div>
  );
}
