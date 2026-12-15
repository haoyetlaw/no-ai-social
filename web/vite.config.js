import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, forward API and media calls to the Docker stack.
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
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
