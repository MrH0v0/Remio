import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Serve the standalone Stage workbench for /stage and /stage/<sessionId> during development.
function stageEntry(): Plugin {
  return {
    name: "remio-stage-entry",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const [pathname, query] = (req.url ?? "").split(/\?(.*)/s);
        if (pathname === "/stage" || pathname.startsWith("/stage/")) req.url = "/stage.html" + (query ? "?" + query : "");
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), stageEntry()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3380",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        stage: fileURLToPath(new URL("./stage.html", import.meta.url)),
      },
    },
  },
});
