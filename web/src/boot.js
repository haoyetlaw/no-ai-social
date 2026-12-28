/**
 * What people see before the app itself is there. Built into a small file of its own that index.html
 * loads first (see boot() in vite.config.js), because on a slow connection the rest takes a while:
 *
 * - it gets the person's language on its way together with the app, not after it;
 * - it says so when loading takes long;
 * - when a part didn't arrive, it tries again, and then offers a button instead of an empty page.
 *
 * It can't import anything. WORDS is filled in by the build, from src/lang: { ms: [file, { English: Malay }] }.
 */
/* global WORDS */
(() => {
  const SLOW_MS = 10_000;
  const TRIES = "human:boot-tries";
  const words = WORDS;

  let chosen = null;
  try {
    chosen = localStorage.getItem("human:language");
  } catch {
    // private mode
  }
  // The same choice as in lib/tr.js.
  const known = (code) => code === "en" || code in words;
  const base = (tag) => tag.toLowerCase().split("-")[0];
  const language = known(chosen) ? chosen : (navigator.languages || [navigator.language || "en"]).map(base).find(known) || "en";
  const [file, there] = words[language] || [null, {}];
  const tr = (text) => there[text] || text;
  if (file) {
    const early = document.createElement("link");
    early.rel = "modulepreload";
    early.href = file;
    document.head.append(early);
  }

  /** The first screen, for as long as the app hasn't replaced it. */
  const screen = () => document.querySelector(".boot");
  function say(text, button) {
    const line = screen()?.querySelector("p");
    if (!line) return;
    line.lang = language;
    line.textContent = text;
    if (!button) return;
    const again = document.createElement("button");
    again.type = "button";
    again.textContent = button;
    again.onclick = startOver;
    line.append(document.createElement("br"), again);
  }

  const tries = (n) => {
    try {
      if (n === undefined) return Number(sessionStorage.getItem(TRIES)) || 0;
      if (n) sessionStorage.setItem(TRIES, n);
      else sessionStorage.removeItem(TRIES);
    } catch {
      return 9; // it can't count, so it leaves trying again to the person
    }
  };

  const partsOf = () => [...document.querySelectorAll('link[rel="modulepreload"], script[type="module"]')].map((el) => el.href || el.src);

  async function startOver() {
    say(tr("Still loading. Your connection is slow"));
    // What arrived already comes from the browser's own copy. Safari would use a failed one again.
    const cache = /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent) ? "reload" : "default";
    await Promise.allSettled(partsOf().map((url) => fetch(url, { cache })));
    location.reload();
  }

  let failed = false;
  function fail() {
    if (failed || !screen()) return;
    failed = true;
    const n = tries();
    if (n < 2) {
      tries(n + 1);
      say(tr("Still loading. Your connection is slow"));
      setTimeout(startOver, 1500 * (n + 1));
    } else say(tr("Human couldn't load. Check your connection"), tr("Try again"));
  }
  window.addEventListener("error", (e) => e.target?.tagName === "SCRIPT" && fail(), true);

  // Safari doesn't always say that a part is missing. If the app isn't there a moment after everything
  // else is, look: importing it again only waits for the one that's already on its way.
  function look() {
    if (failed || !screen()) return;
    const app = document.querySelector('script[type="module"]').src;
    const there = (url) => fetch(url).then((r) => r.ok || Promise.reject(r));
    Promise.all([import(/* @vite-ignore */ app), ...partsOf().map(there)]).catch(fail);
  }
  const lookSoon = () => setTimeout(look, 1000);
  if (document.readyState === "complete") lookSoon();
  else window.addEventListener("load", lookSoon);
  setTimeout(() => !failed && say(tr("Still loading. Your connection is slow")), SLOW_MS);
  window.addEventListener("load", () => setTimeout(() => screen() || tries(0), 0));
})();
