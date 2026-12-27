/**
 * Checks the app's translations (see docs/LANGUAGES.md). Part of `npm run lint`.
 *
 *   node scripts/lang.mjs              every phrase is translated, and nothing is left over
 *   node scripts/lang.mjs missing fr   lists what src/lang/fr.json still needs, as JSON to fill in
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

const phrases = new Map(); // English → where it's used
const problems = [];
const found = (text, where) => phrases.has(text) || phrases.set(text, where);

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

function readServer(root) {
  for (const file of filesIn(join(root, "api/src"), /\.rs$/)) {
    if (/\/(admin\w*|samples)\.rs$/.test(file)) continue;
    const code = readFileSync(file, "utf8").split("#[cfg(test)]")[0];
    const where = relative(root, file);
    for (const m of code.matchAll(/AppError::(?!Internal)\w+\(/g)) {
      // Up to the bracket that closes it, skipping over the ones inside the text.
      let depth = 1;
      let end = m.index + m[0].length;
      for (const t of code.slice(end).matchAll(/"(?:[^"\\]|\\.)*"|[()]/gs)) {
        depth += t[0] === "(" ? 1 : t[0] === ")" ? -1 : 0;
        if (!depth) { end += t.index; break; }
      }
      for (const [, text] of code.slice(m.index, end).matchAll(RUST_TEXT)) if (isPhrase(text)) found(unquote(text), where);
    }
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

const [command, code] = process.argv.slice(2);
const oneALine = (entries) => `{\n${entries.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n}`;
const load = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

if (command === "missing") {
  const have = load(join(LANG, `${code}.json`));
  console.log(oneALine([...phrases.keys()].filter((p) => !have[p]).map((p) => [p, ""])));
  process.exit();
}

for (const file of filesIn(LANG, /\.json$/)) {
  const name = relative(WEB, file);
  let words = load(file);
  if (command === "tidy") {
    words = Object.fromEntries(Object.entries(words).filter(([k]) => phrases.has(k) || !whole).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(file, `${oneALine(Object.entries(words))}\n`);
  }
  for (const [english, where] of phrases) if (!words[english]) problems.push(`${name}: no translation for (${where}): ${english}`);
  for (const [english, translated] of Object.entries(words)) {
    if (whole && !phrases.has(english)) problems.push(`${name}: the app no longer says (npm run lang tidy removes it): ${english}`);
    for (const text of typeof translated === "string" ? [translated] : Object.values(translated)) {
      const extra = blanks(text).filter((b) => !blanks(english).includes(b));
      const lost = typeof translated === "string" ? blanks(english).filter((b) => !blanks(text).includes(b)) : [];
      if (extra.length || lost.length) problems.push(`${name}: ${[...lost.map((b) => `${b} is missing`), ...extra.map((b) => `${b} doesn't belong`)].join(", ")} in the translation of: ${english}`);
    }
  }
}

if (problems.length) {
  console.error(`${problems.join("\n")}\n\n${problems.length} to fix. See docs/LANGUAGES.md.`);
  process.exit(1);
}
console.log(`${phrases.size} phrases, all translated.`);
