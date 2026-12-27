/** Copies text. Browsers only offer navigator.clipboard on https, so home servers need the old way. */
export async function copyText(text) {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* try the old way */
    }
  }
  const box = document.createElement("textarea");
  box.value = text;
  box.readOnly = true;
  box.style.cssText = "position:fixed;top:0;opacity:0";
  // Inside the open dialog, if there is one: its focus handling would take the selection away.
  (document.querySelector('[role="dialog"]') || document.body).append(box);
  const before = document.activeElement;
  box.select();
  const ok = document.execCommand("copy");
  box.remove();
  before?.focus?.({ preventScroll: true });
  return ok;
}
