import { defineConfig } from "vite";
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

// In dev, forward API and media calls to the Docker stack.
export default defineConfig({
  plugins: [react(), usedIconWeights(), launchScreens()],
  css: { postcss: { plugins: [textInRem()] } },
  build: {
    rollupOptions: {
      // reply.html sends what's typed in the Android app's notifications (src/reply.js).
      input: ["index.html", "reply.html"],
      output: {
        // React and the router change rarely: keep them in their own file so browsers
        // keep it cached across app updates.
        manualChunks(id) {
          if (/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(id)) return "react";
          return undefined;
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
