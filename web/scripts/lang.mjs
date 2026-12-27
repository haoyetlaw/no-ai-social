/**
 * Checks the app's translations (see docs/LANGUAGES.md). Part of `npm run lint`.
 *
 *   node scripts/lang.mjs              every phrase is translated, and nothing is left over
 *   node scripts/lang.mjs missing fr   lists what src/lang/fr.json still needs, as JSON to fill in
 *   node scripts/lang.mjs missing fr api   the same for api/src/lang/fr.json
 *   node scripts/lang.mjs tidy         sorts the files and drops phrases the app no longer has
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const espree = createRequire(require.resolve("eslint"))("espree");

const WEB = fileURLToPath(new URL("..", import.meta.url));
const LANG = join(WEB, "src/lang");
/** In English only: what admins and moderators use, and the terms. */
const ENGLISH_ONLY = /\/(Admin\w*|BulkBar|CardTable|Decide|Legal)\.jsx$/;
/** Names, which are the same in every language. */
const NAMES = new Set(["Human", "Google", "GIPHY"]);

const filesIn = (dir, wanted) => readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => wanted.test(f)).sort();

const phrases = new Map(); // English → where it's used, in src/lang
const sent = new Map(); // the same for the emails and notifications the API sends, in api/src/lang
const problems = [];
const found = (text, where, list = phrases) => list.has(text) || list.set(text, where);

/* ---------- the app ---------- */

/** The {name}s and <a>s in a phrase. */
const blanks = (text) => [...new Set([...text.matchAll(/\{(\w+)\}|<([a-z])>/g)].map((m) => m[1] || `<${m[2]}>`))].sort();

function readApp(file) {
  const where = (node) => `${relative(WEB, file)}:${node.loc.start.line}`;
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "CallExpression" && /^trn?$/.test(node.callee.name)) call(node);
    if (node.type === "JSXText" && !ENGLISH_ONLY.test(file)) {
      const text = node.value.trim();
      if (/\p{L}{2}/u.test(text) && !NAMES.has(text)) problems.push(`${where(node)}: put this text in tr(): ${text.slice(0, 80)}`);
    }
    for (const k in node) if (k !== "loc") walk(node[k]);
  };
  const call = (node) => {
    const counted = node.callee.name === "trn";
    const key = node.arguments[counted ? 2 : 0];
    if (key?.type !== "Literal") return problems.push(`${where(node)}: ${node.callee.name}() needs the words themselves, so they can be found here`);
    const vars = node.arguments[counted ? 3 : 1];
    if (!vars || vars.type === "ObjectExpression") {
      const given = (vars?.properties || []).map((p) => p.key?.name);
      const lacks = blanks(key.value).map((b) => b.replace(/[<>]/g, "")).filter((b) => !given.includes(b) && !(counted && b === "n"));
      if (lacks.length) problems.push(`${where(node)}: nothing given for ${lacks.join(", ")} in: ${key.value}`);
    }
    found(key.value, where(node));
  };
  walk(espree.parse(readFileSync(file, "utf8"), { ecmaVersion: 2023, sourceType: "module", ecmaFeatures: { jsx: true }, loc: true }).body);
}

/* ---------- what the server says ---------- */

const RUST_TEXT = /"((?:[^"\\]|\\.)*)"/gs;
const unquote = (s) => s.replace(/\\\n\s*/g, "").replace(/\\(.)/g, "$1");
const isPhrase = (s) => /^\p{Lu}|^@?\{/u.test(s) && s.includes(" ");

/** What's between the brackets of a call, skipping over the ones inside text. `at` is after "(". */
function inside(code, at, onlyFirst = false) {
  let depth = 1;
  for (const t of code.slice(at).matchAll(/"(?:[^"\\]|\\.)*"|[()[\]{},]/gs)) {
    if ("([{".includes(t[0])) depth++;
    else if (")]}".includes(t[0])) depth--;
    if (!depth || (onlyFirst && depth === 1 && t[0] === ",")) return code.slice(at, at + t.index);
  }
  return "";
}

function readServer(root) {
  for (const file of filesIn(join(root, "api/src"), /\.rs$/)) {
    if (/\/(admin\w*|samples)\.rs$/.test(file)) continue;
    const code = readFileSync(file, "utf8").split("#[cfg(test)]")[0];
    const where = relative(root, file);
    for (const m of code.matchAll(/AppError::(?!Internal)\w+\(/g)) {
      for (const [, text] of inside(code, m.index + m[0].length).matchAll(RUST_TEXT)) if (isPhrase(text)) found(unquote(text), where);
    }
    // l.tr("…") and l.fill("…", …), also with an `if` that picks the words.
    for (const m of code.matchAll(/\.(?:tr|fill)\(/g)) {
      for (const [, text] of inside(code, m.index + m[0].length, true).replace(/== "[^"]*"/g, "").matchAll(RUST_TEXT)) found(unquote(text), where, sent);
    }
    if (file.endsWith("mailer.rs")) for (const [, text] of code.matchAll(/Cow::Borrowed\(\s*"((?:[^"\\]|\\.)*)"/g)) found(unquote(text), where, sent);
    for (const [, text] of code.matchAll(/(?:#\[error\(|const \w+: &str = |return Err\(|"reason": |=> )"((?:[^"\\]|\\.)*)"/g)) {
      if (/error\.rs$|media\.rs$|routes\/auth\.rs$/.test(file) && isPhrase(text) && text !== "{0}") found(unquote(text), where);
    }
  }
  for (const file of filesIn(join(root, "worker/app"), /\.py$/)) {
    for (const m of readFileSync(file, "utf8").matchAll(/(?:HTTPException\(400, |Bad\w+\(|error=)"([^"]+)"/g)) found(m[1], relative(root, file));
  }
}

for (const file of filesIn(join(WEB, "src"), /\.jsx?$/)) if (!file.endsWith("lib/tr.js")) readApp(file);
const root = join(WEB, "..");
const whole = existsSync(join(root, "api/src")) && existsSync(join(root, "worker/app"));
if (whole) readServer(root);

/* ---------- the translations ---------- */

const [command, code, part] = process.argv.slice(2);
const API = join(root, "api/src/lang");
const oneALine = (entries) => `{\n${entries.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n}`;
const load = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

if (command === "missing") {
  const [dir, list] = part === "api" ? [API, sent] : [LANG, phrases];
  const have = load(join(dir, `${code}.json`));
  console.log(oneALine([...list.keys()].filter((p) => !have[p]).map((p) => [p, ""])));
  process.exit();
}

function check(file, list) {
  const name = relative(root, file);
  let words = load(file);
  if (command === "tidy") {
    words = Object.fromEntries(Object.entries(words).filter(([k]) => list.has(k) || !whole).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(file, `${oneALine(Object.entries(words))}\n`);
  }
  for (const [english, where] of list) if (!words[english]) problems.push(`${name}: no translation for (${where}): ${english}`);
  for (const [english, translated] of Object.entries(words)) {
    if (whole && !list.has(english)) problems.push(`${name}: no longer used (npm run lang tidy removes it): ${english}`);
    for (const text of typeof translated === "string" ? [translated] : Object.values(translated)) {
      const extra = blanks(text).filter((b) => !blanks(english).includes(b));
      const lost = typeof translated === "string" ? blanks(english).filter((b) => !blanks(text).includes(b)) : [];
      if (extra.length || lost.length) problems.push(`${name}: ${[...lost.map((b) => `${b} is missing`), ...extra.map((b) => `${b} doesn't belong`)].join(", ")} in the translation of: ${english}`);
    }
  }
}

for (const file of filesIn(LANG, /\.json$/)) {
  check(file, phrases);
  if (whole) check(join(API, file.slice(LANG.length + 1)), sent);
}

if (problems.length) {
  console.error(`${problems.join("\n")}\n\n${problems.length} to fix. See docs/LANGUAGES.md.`);
  process.exit(1);
}
console.log(`${phrases.size + sent.size} phrases, all translated.`);
