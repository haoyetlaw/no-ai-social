let last = null;

/**
 * A short message at the bottom of the screen. With an action it stays longer and shows a
 * button: toast("Post deleted", { action: "Undo", onAction }).
 */
export function toast(msg, { action, onAction } = {}) {
  last?.remove();
  const el = document.createElement("div");
  last = el;
  el.className = action ? "toast has-action" : "toast";
  el.setAttribute("role", "status");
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
  document.body.append(el);
  leaveIn(action ? 8000 : 3000);
}
