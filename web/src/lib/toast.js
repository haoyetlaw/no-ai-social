import { byKeyboard } from "./a11y";

let last = null;

// Always in the page: a screen reader only speaks up about a change inside something it already
// knows, not about a message that arrives together with its own box.
const host = document.createElement("div");
host.className = "toasts";
host.setAttribute("role", "status");
document.body.append(host);

/**
 * A short message at the bottom of the screen. With an action it stays longer and shows a
 * button: toast("Post deleted", { action: "Undo", onAction }). Returns a function that takes it away.
 */
export function toast(msg, { action, onAction } = {}) {
  last?.remove();
  const el = document.createElement("div");
  last = el;
  el.className = action ? "toast has-action" : "toast";
  const text = document.createElement("span");
  text.textContent = msg;
  el.append(text);
  let timer;
  const leaveIn = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => el.remove(), ms);
  };
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action;
    button.onclick = () => {
      el.remove();
      onAction();
    };
    el.append(button);
    // Doesn't vanish from under someone who is about to press it.
    el.onpointerenter = el.onfocusin = () => clearTimeout(timer);
    el.onpointerleave = el.onfocusout = () => leaveIn(3000);
  }
  host.append(el);
  leaveIn(action ? 8000 : 3000);
  // What was deleted took the keyboard's place with it: Undo is the best place to go on from.
  if (action && byKeyboard()) {
    setTimeout(() => (!document.activeElement || document.activeElement === document.body) && el.querySelector("button")?.focus({ preventScroll: true }), 50);
  }
  return () => el.remove();
}
