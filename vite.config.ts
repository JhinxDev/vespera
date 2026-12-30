import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The dev server passes these on. The Host stays as it is, because the server compares it with Origin. */
const backend = "http://127.0.0.1:4660";

export default defineConfig({
  root: resolve(import.meta.dirname, "web"),
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // Patterns, so that the page at /api-mcp stays with the dev server.
    proxy: {
      "^/(api|mcp)(/|$|\\?)": { target: backend },
      "^/live-browser(/|$|\\?)": { target: backend, ws: true },
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist/web"),
    emptyOutDir: true,
  },
});
