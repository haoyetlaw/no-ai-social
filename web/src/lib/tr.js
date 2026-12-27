/**
 * The app's words in the person's language.
 *
 *   tr("Log in")                                     "Log masuk"
 *   tr("Added to {title}", { title })                words with something filled in
 *   tr("New? <a>Join</a>", { a: (c) => <b>{c}</b> })  words with a link or bold part in them
 *   trn(3, "{n} like", "{n} likes")                  words that depend on a number
 *
 * The English is the key, and shows when a translation is missing. When one English word needs two
 * translations, say which is meant after a bar: tr("Post|verb") shows "Post" in English.
 *
 * Each language is a file in src/lang (see docs/LANGUAGES.md). It's loaded before anything that
 * uses it runs, so tr() also works outside components. Choosing another language reloads the page.
 */
import { Fragment, createElement } from "react";
import { LANGUAGES } from "../lang/languages";

const KEY = "human:language";
/** Set while a choice made on this device hasn't reached the account yet. */
const NEWER = "human:language:new";
const files = import.meta.glob("../lang/*.json", { import: "default" });

const saved = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // private mode
  }
};
const save = (key, value) => {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* private mode */
  }
};

const known = (code) => LANGUAGES.some((l) => l.code === code);
const base = (tag) => tag.toLowerCase().split("-")[0];
const wanted = navigator.languages?.length ? navigator.languages : [navigator.language || "en"];

/** The first of the device's languages that the app has. */
export const deviceLanguage = wanted.map(base).find(known) || "en";

/** The language chosen in the app, or null to go by the device. */
export const chosenLanguage = () => (known(saved(KEY)) ? saved(KEY) : null);

/** The language on the screen now. */
export const language = chosenLanguage() || deviceLanguage;

/** For dates and numbers: the device's own version of the language, such as British English. */
export const locale = wanted.find((tag) => base(tag) === language) || LANGUAGES.find((l) => l.code === language).locale;

let words = {};
if (language !== "en") {
  try {
    words = await files[`../lang/${language}.json`]();
  } catch {
    /* no connection: English is better than nothing */
  }
}
document.documentElement.lang = Object.keys(words).length ? language : "en";

const plurals = new Intl.PluralRules(language);
const numbers = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });

/** 1234 as "1.2K". */
export function count(n) {
  if (n < 1000) return String(n);
  if (language !== "en") return numbers.format(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

const plain = (key) => key.replace(/\|[a-z ]+$/, "");

export function tr(key, vars) {
  return key ? fill(words[key] ?? plain(key), vars) : key;
}

/** `one` and `other` are the English for 1 and for any other number. {n} is the number, shortened. */
export function trn(n, one, other, vars) {
  const found = words[other];
  // A language with more forms than English lists them: { "one": …, "few": …, "other": … }
  const text = typeof found === "object" ? found[plurals.select(n)] || found.other : found;
  return fill(text ?? plain(n === 1 ? one : other), { n: count(n), ...vars });
}

const PART = /<([a-z])>(.*?)<\/\1>|\{(\w+)\}/gs;

function fill(text, vars) {
  if (!vars) return text;
  const out = [];
  let at = 0;
  for (const m of text.matchAll(PART)) {
    const [whole, tag, inside, name] = m;
    const value = tag ? vars[tag]?.(fill(inside, vars)) : vars[name];
    out.push(text.slice(at, m.index), value === undefined && name && !(name in vars) ? whole : value);
    at = m.index + whole.length;
  }
  out.push(text.slice(at));
  if (out.every((x) => typeof x !== "object" || x === null)) return out.map((x) => x ?? "").join("");
  return out.map((x, i) => createElement(Fragment, { key: i }, x));
}

/** "ann, bo and cy" */
export const listOf = (names, type = "conjunction") => (type === "conjunction" && language === "en" ? english(names) : new Intl.ListFormat(language, { type }).format(names));
const english = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/* ---------- what the server says ---------- */

/** "5 January 2027", as the server writes it. */
const inWords = (day) => (Number.isNaN(Date.parse(day)) ? day : new Date(day).toLocaleDateString(locale, { dateStyle: "long" }));

let patterns = null;

/** Messages from the server come in English, some with a name or a number already in them. */
export function trServer(text) {
  if (!text || language === "en") return text;
  if (typeof words[text] === "string") return words[text];
  patterns ||= Object.keys(words)
    .filter((k) => k.includes("{") && !k.includes("<"))
    // The ones with the most fixed words first, so "{name} is taken" can't win over a closer match.
    .sort((a, b) => b.replace(/\{\w+\}/g, "").length - a.replace(/\{\w+\}/g, "").length)
    .map((k) => {
      const names = [];
      const source = k.split(/(\{\w+\})/).map((p) => (/^\{\w+\}$/.test(p) ? (names.push(p.slice(1, -1)), "(.+)") : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return { key: k, names, re: new RegExp(`^${source.join("")}$`, "s") };
    });
  for (const { key, names, re } of patterns) {
    const m = re.exec(text);
    if (m) return tr(key, Object.fromEntries(names.map((name, i) => [name, name === "date" ? inWords(m[i + 1]) : m[i + 1]])));
  }
  return text;
}

/* ---------- choosing ---------- */

/** Remembers the choice on this device. `code` is null to go by the device. */
export function rememberLanguage(code, { newer = false } = {}) {
  save(KEY, code);
  save(NEWER, newer && "1");
}

/** Shows the app in the chosen language, if it isn't already. */
export function showLanguage() {
  if ((chosenLanguage() || deviceLanguage) !== language) window.location.reload();
}

/**
 * What to tell the account after signing in, or null. The account's choice counts on every device,
 * unless another was picked here just before. The server also needs to know what "same as the
 * device" means, for the emails and notifications it sends.
 */
export function matchAccount(user) {
  if (user.language === undefined) return null; // an older server
  if (saved(NEWER)) return { language: chosenLanguage() || "" };
  rememberLanguage(user.language);
  const shown = chosenLanguage() || deviceLanguage;
  return !user.language && user.device_language !== shown ? { device_language: shown } : null;
}
export const accountMatched = () => save(NEWER, null);
