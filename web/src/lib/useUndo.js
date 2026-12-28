import { useCallback, useEffect, useRef, useState } from "react";

const SETTLE_MS = 400;
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Steps back through the changes of an edit. A drag or a run of typing counts as one step: a step
 * ends when nothing has changed for a moment. ready: false until the edit is what it starts from.
 */
export function useUndo(value, setValue, ready = true) {
  const past = useRef([]);
  const settled = useRef(null);
  const latest = useRef(value);
  latest.current = value;
  const [steps, setSteps] = useState(0);

  const settle = useCallback(() => {
    if (!settled.current || same(settled.current, latest.current)) return;
    past.current.push(settled.current);
    settled.current = latest.current;
    setSteps(past.current.length);
  }, []);

  useEffect(() => {
    if (!ready) return;
    settled.current ||= value;
    const t = setTimeout(settle, SETTLE_MS);
    return () => clearTimeout(t);
  }, [value, ready, settle]);

  const undo = useCallback(() => {
    settle();
    const before = past.current.pop();
    if (!before) return;
    settled.current = before;
    setSteps(past.current.length);
    setValue(before);
  }, [settle, setValue]);

  /** Ctrl+Z, except in a text field, which has its own. */
  const onKeyDown = (e) => {
    if (e.key.toLowerCase() !== "z" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.target.matches("textarea, input:not([type=range])")) return;
    e.preventDefault();
    undo();
  };
  return { undo, canUndo: steps > 0, onKeyDown };
}
