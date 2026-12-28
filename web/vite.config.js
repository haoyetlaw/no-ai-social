import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { defineConfig, minifySync } from "vite";
import react from "@vitejs/plugin-react";
import screens from "./src/lib/launch-screens.json" with { type: "json" };

/**
 * Every icon comes in six weights and the app draws three of them (see Icon.jsx). Leaving the
 * others out makes each icon less than half the size.
 */
function usedIconWeights() {
  const unused = ["duotone", "light", "thin"];
  return {
    name: "used-icon-weights",
    apply: "build",
    transform(code, id) {
      if (!/@phosphor-icons\/react\/dist\/defs\//.test(id)) return null;
      const icon = this.parse(code).body.find((n) => n.type === "VariableDeclaration")?.declarations[0].init;
      const weights = icon?.arguments?.[0]?.elements;
      if (!weights) this.error("The icon files look different now: update or remove usedIconWeights");
      const kept = weights.filter((w) => !unused.includes(w.elements[0].value)).map((w) => code.slice(w.start, w.end));
      return { code: `${code.slice(0, weights[0].start)}${kept.join(",")}${code.slice(weights.at(-1).end)}`, map: null };
    },
  };
}

/**
 * Text sizes are written in px and built as rem, so they grow with the text size chosen in the
 * browser or in Settings > Accessibility. 16px is what browsers start from.
 */
function textInRem() {
  const rem = (value) => value.replace(/(\d*\.?\d+)px\b/g, (_, px) => `${+(px / 16).toFixed(5)}rem`);
  return {
    postcssPlugin: "text-in-rem",
    Declaration(d) {
      if ((d.prop === "font" || d.prop === "font-size" || d.prop === "line-height" || d.prop.startsWith("--fs-")) && d.value.includes("px")) d.value = rem(d.value);
    },
  };
}

/**
 * What an iPhone or iPad shows while the app on its Home Screen starts. Safari only uses a picture
 * that fits the screen exactly, so there's one for every size (web/assets/make-iphone-images.py).
 */
function launchScreens() {
  const link = (look, [w, h, scale], turned) => ({
    tag: "link",
    injectTo: "head",
    attrs: {
      rel: "apple-touch-startup-image",
      // Safari gives the width and height as if the device were upright, whichever way it's held.
      media: `(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${scale}) and (orientation: ${turned ? "landscape" : "portrait"}) and (prefers-color-scheme: ${look})`,
      href: `/launch/${look}-${turned ? `${h}x${w}` : `${w}x${h}`}@${scale}.png`,
    },
  });
  return {
    name: "launch-screens",
    transformIndexHtml: () =>
      ["light", "dark"].flatMap((look) => screens.flatMap((s) => (s[3] ? [link(look, s), link(look, s, true)] : [link(look, s)]))),
  };
}

/** Puts src/boot.js first in index.html, and lets the first screen show before the styles are there. */
function boot() {
  const here = (path) => fileURLToPath(new URL(path, import.meta.url));
  return {
    name: "boot",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const source = readFileSync(here("src/boot.js"), "utf8");
        const phrases = [...new Set([...source.matchAll(/\btr\("([^"]+)"\)/g)].map((m) => m[1]))];
        const words = {};
        for (const chunk of Object.values(bundle)) {
          const code = /\/src\/lang\/(\w+)\.json$/.exec(chunk.facadeModuleId || "")?.[1];
          if (!code) continue;
          const all = JSON.parse(readFileSync(here(`src/lang/${code}.json`), "utf8"));
          words[code] = [`/${chunk.fileName}`, Object.fromEntries(phrases.map((p) => [p, all[p]]))];
        }
        if (!Object.keys(words).length) this.error("boot() didn't find the language files");
        const { code } = minifySync("boot.js", source.replace("WORDS;", `${JSON.stringify(words)};`));
        const file = this.getFileName(this.emitFile({ type: "asset", name: "boot.js", source: code }));
        const page = bundle["index.html"];
        const styles = /\s*<link rel="stylesheet"[^>]*>/.exec(page.source)?.[0];
        if (!styles) this.error("boot() didn't find the stylesheet in index.html");
        // In the body, a stylesheet holds up only what comes after it, and the app's own scripts.
        page.source = page.source
          .replace(styles, "")
          .replace("</title>", `</title>\n    <script async src="/${file}"></script>`)
          .replace("</body>", `${styles.trimEnd()}\n  </body>`);
      },
    },
  };
}

/** Packs the scripts and styles as small as they get, once, so the web server doesn't have to (nginx.conf). */
function packed() {
  let dir;
  return {
    name: "packed",
    apply: "build",
    configResolved: (c) => (dir = join(c.root, c.build.outDir, "assets")),
    writeBundle() {
      for (const name of readdirSync(dir).filter((f) => /\.(js|css)$/.test(f))) {
        const data = readFileSync(join(dir, name));
        writeFileSync(join(dir, `${name}.gz`), gzipSync(data, { level: 9 }));
        writeFileSync(join(dir, `${name}.br`), brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }));
      }
    },
  };
}

/** Everything a file needs before it can run: what it imports, and what those import. */
function needs(entry, build, found = new Set()) {
  if (found.has(entry)) return found;
  found.add(entry);
  build.getModuleInfo(entry)?.importedIds.forEach((id) => needs(id, build, found));
  return found;
}
let first = null;
/** Which of the two files that load first a module belongs in, if any. */
function firstLoad(build) {
  if (first) return first;
  const src = (name) => fileURLToPath(new URL(`src/${name}`, import.meta.url));
  const reply = needs(src("reply.js"), build);
  first = new Map();
  for (const id of needs(src("main.jsx"), build)) if (id !== src("main.jsx")) first.set(id, reply.has(id) ? "base" : "app");
  return first;
}

// In dev, forward API and media calls to the Docker stack.
export default defineConfig({
  plugins: [react(), usedIconWeights(), launchScreens(), boot(), packed()],
  css: { postcss: { plugins: [textInRem()] } },
  build: {
    rollupOptions: {
      // reply.html sends what's typed in the Android app's notifications (src/reply.js).
      input: ["index.html", "reply.html"],
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            // React and the router change rarely: keep them in their own file so browsers
            // keep it cached across app updates.
            { name: "react", test: /node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//, priority: 3 },
            // What every page needs goes in one file: 40 small ones each wait for their turn on a slow
            // connection. What reply.html uses too is a second one, so it doesn't load the whole app.
            { debugName: "first load", name: (id, ctx) => (id.endsWith(".css") ? null : firstLoad(ctx).get(id)), priority: 2 },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.API_PROXY || "http://localhost:8080", ws: true },
      "/media": process.env.MEDIA_PROXY || "http://localhost:8080",
    },
  },
});
