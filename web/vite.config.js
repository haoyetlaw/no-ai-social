import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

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

// In dev, forward API and media calls to the Docker stack.
export default defineConfig({
  plugins: [react(), usedIconWeights()],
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
