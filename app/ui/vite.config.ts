import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Tauri: frontendDist = ../ui/dist, devUrl = http://localhost:5173
export default defineConfig(({ mode }) => {
  // 既定のサーバーの URL は、リポジトリ直下の .env.local（.gitignore 済み）の MYREC_SERVER_URL から。公開リポジトリには書かない
  const env = loadEnv(mode, "../..", "MYREC_");
  const serverUrl = (env.MYREC_SERVER_URL || "").trim().replace(/\/+$/, "");
  return {
    base: "./",
    plugins: [react()],
    clearScreen: false,
    define: { __MYREC_SERVER_URL__: JSON.stringify(serverUrl) },
    // ブラウザ版の開発（--mode web）では、/v1 を手元のサーバー（server/、既定 8787）へ渡す
    server: { port: 5173, strictPort: true, proxy: { "/v1/events": { target: "ws://127.0.0.1:8787", ws: true }, "/v1": "http://127.0.0.1:8787", "/mcp": "http://127.0.0.1:8787", "/s/": "http://127.0.0.1:8787" } },
    build: { outDir: "dist", emptyOutDir: true, target: "safari15" },
  };
});
