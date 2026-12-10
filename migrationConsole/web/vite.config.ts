import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react(), mode === "sample" && {
    name: "workflow-sample",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replace("/src/main.tsx", "/src/sample/start.ts");
    },
    configureServer(server) {
      const worker = readFileSync(new URL(import.meta.resolve("msw/mockServiceWorker.js")));
      server.middlewares.use("/mockServiceWorker.js", (_req, res) => {
        res.setHeader("Content-Type", "text/javascript");
        res.end(worker);
      });
      // A missing fixture must never fall through to the live development API.
      server.middlewares.use("/api", (_req, res) => {
        res.writeHead(501, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "This action needs a connected cluster." }));
      });
    },
  }],
  resolve: {
    preserveSymlinks: true,
  },
  server: {
    host: "127.0.0.1",
    port: mode === "sample" ? 5174 : 5173,
    strictPort: mode === "sample",
    proxy: mode === "sample" ? undefined : {
      "/api": "http://127.0.0.1:8000",
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    exclude: ["e2e/**", "node_modules/**"],
    css: true,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/test/**", "src/sample/**", "src/api/schema.generated.ts"],
      reporter: ["text", "lcov"],
      reportsDirectory: "./coverage",
    },
  },
}));
