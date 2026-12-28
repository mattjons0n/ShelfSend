import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/** Builds the script the Windows app injects into the ShelfSend page. */
export default defineConfig({
  root: fileURLToPath(new URL("../../client", import.meta.url)),
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("./generated", import.meta.url)),
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(new URL("../../client/src/windows-app/main.ts", import.meta.url)),
      formats: ["iife"],
      name: "ShelfSendWindowsBridge",
      fileName: () => "bridge.js",
    },
  },
});
