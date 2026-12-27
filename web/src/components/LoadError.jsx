import { tr } from "../lib/tr";
/** A list that failed to load says so and offers another go, instead of looking empty. */
export default function LoadError({ message, onRetry }) {
  return (
    <p className="load-error" role="alert">
      <span>{message}</span>
      <button type="button" className="btn small" onClick={onRetry}>{tr("Try again")}</button>
    </p>
  );
}
