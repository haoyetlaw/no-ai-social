import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, forward API and media calls to the Docker stack.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.API_PROXY || "http://localhost:8080", ws: true },
      "/media": process.env.MEDIA_PROXY || "http://localhost:8080",
    },
  },
});
