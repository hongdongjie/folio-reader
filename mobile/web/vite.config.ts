import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  root: __dirname,
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@shared": path.resolve(__dirname, "../shared"),
      "@": path.resolve(__dirname, "../../src"),
    },
  },
  clearScreen: false,
  server: {
    port: 1425,
    strictPort: false,
    host: "127.0.0.1",
  },
  build: {
    outDir: "../../dist/mobile-web",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/foliate-js/")) return "epub";
          if (id.includes("node_modules/marked/") || id.includes("node_modules/dompurify/")) {
            return "markdown";
          }
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/zustand/")
          ) {
            return "react";
          }
          return undefined;
        },
      },
    },
  },
});
