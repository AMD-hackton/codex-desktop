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
    target: "chrome105",
  },
});
