import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      // Tauri watches src-tauri itself; a Vite reload loop on Rust edits would
      // race the desktop rebuild.
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: ["es2022", "chrome119", "safari17.4"],
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("node_modules/pdfjs-dist")) return "vendor-pdf";
          if (normalized.includes("node_modules/@xterm")) return "vendor-xterm";
          if (normalized.includes("node_modules/highlight.js")) return "vendor-hljs";
          if (normalized.includes("node_modules/fflate")) return "vendor-zip";
          if (
            normalized.includes("node_modules/react-dom") ||
            normalized.includes("node_modules/react/") ||
            normalized.includes("node_modules/scheduler")
          ) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
});
