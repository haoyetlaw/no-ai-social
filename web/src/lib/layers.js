import { useEffect, useRef } from "react";
import { composing } from "./keys";

// Dialogs, menus and viewers stack on top of each other. Only the top one answers Escape
// (and Android's back button), so closing a menu never also closes the dialog behind it.
const layers = [];

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), video[controls], audio[controls], summary, [tabindex]:not([tabindex="-1"])';

window.addEventListener(
  "keydown",
  (e) => {
    if (composing(e)) return;
    // A card that only rings doesn't get in the way of what someone goes on doing beside it.
    const top = layers.filter((l) => !l.beside || l.trap()?.contains(document.activeElement)).pop();
    if (!top) return;
    if (e.key === "Escape" && top.close) {
      e.preventDefault();
      e.stopPropagation();
      top.close();
    } else if (e.key === "Tab" && top.trap) keepInside(e, top.trap());
  },
  true
);

/** Tab goes round inside the dialog instead of wandering onto the page behind it. */
function keepInside(e, box) {
  if (!box) return;
  const all = [...box.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
  if (!all.length) {
    e.preventDefault();
    box.focus();
    return;
  }
  const first = all[0];
  const last = all[all.length - 1];
  const at = document.activeElement;
  if (!box.contains(at)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && (at === first || at === box)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && at === last) {
    e.preventDefault();
    first.focus();
  }
}

/** Escape calls `close` while `active`, if nothing newer is open on top. */
export function useEscape(close, active = true) {
  const cb = useRef(close);
  cb.current = close;
  useEffect(() => {
    if (!active) return;
    const layer = { close: () => cb.current() };
    layers.push(layer);
    return () => void layers.splice(layers.indexOf(layer), 1);
  }, [active]);
}

/**
 * For a call, which isn't closed with Escape: while `active`, Tab stays inside and nothing below
 * answers Escape. Focus comes in when it appears and goes back when it's over. With `beside`, that
 * only counts while focus is in it: the page next to it can still be used.
 */
export function useHoldFocus(box, shown, { active = shown, beside = false } = {}) {
  useEffect(() => {
    if (!shown) return;
    const before = document.activeElement;
    box.current?.focus({ preventScroll: true });
    const el = box.current;
    return () => {
      const at = document.activeElement;
      if (before?.isConnected && (!at || at === document.body || el?.contains(at))) before.focus?.({ preventScroll: true });
    };
  }, [box, shown]);
  useEffect(() => {
    if (!active) return;
    const layer = { trap: () => box.current, beside };
    layers.push(layer);
    return () => void layers.splice(layers.indexOf(layer), 1);
  }, [box, active, beside]);
}

// How many open layers want the page behind them to stay still.
let locks = 0;

/**
 * Makes an element behave as a dialog: the page behind stays still, focus moves in, Tab stays
 * inside, Escape closes, and focus goes back to where it was. Put the returned ref on the
 * dialog's element, with tabIndex={-1}.
 */
export function useDialog(close) {
  const box = useRef(null);
  const cb = useRef(close);
  cb.current = close;
  useEffect(() => {
    const before = document.activeElement;
    const layer = { close: () => cb.current(), trap: () => box.current };
    layers.push(layer);
    locks += 1;
    document.body.classList.add("no-scroll");
    // A field that focused itself (autoFocus) keeps the focus.
    if (box.current && !box.current.contains(document.activeElement)) box.current.focus({ preventScroll: true });
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      locks -= 1;
      if (!locks) document.body.classList.remove("no-scroll");
      if (before?.isConnected) before.focus?.({ preventScroll: true });
    };
  }, []);
  return box;
}
