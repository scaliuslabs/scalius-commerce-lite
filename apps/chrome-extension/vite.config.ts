import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";

// The side panel page and the background service worker (a module worker, so
// it may import shared chunks), built into dist/: load that folder at
// chrome://extensions (Developer mode → Load unpacked). public/ holds the
// manifest and icons, copied as they are.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The extension reads no env, and anyone can download it: never load .env* files.
  envDir: false,
  resolve: { alias: { "node:zlib": fileURLToPath(new URL("./src/lib/no-zlib.ts", import.meta.url)) } },
  worker: { format: "es" },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
    modulePreload: false,
    rolldownOptions: {
      input: { sidepanel: "sidepanel.html", background: "src/background.ts" },
      output: {
        entryFileNames: (chunk) => (chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js"),
      },
    },
  },
});
