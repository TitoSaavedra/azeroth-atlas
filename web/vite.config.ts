import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const API_TARGET = "http://127.0.0.1:3102";
const CADDY_TARGET = "http://127.0.0.1:3100";

// Vendor chunks: Leaflet and the OpenTelemetry browser SDK change rarely, so they
// get their own long-cached files instead of living in the app entry chunk.
function vendorChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) {
    return undefined;
  }
  if (id.includes("/leaflet/")) {
    return "leaflet";
  }
  if (id.includes("/@opentelemetry/")) {
    return "telemetry";
  }
  return undefined;
}

export default defineConfig({
  plugins: [svelte()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: API_TARGET, changeOrigin: false },
      "/tiles": { target: CADDY_TARGET, changeOrigin: false },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: {
      "/api": { target: API_TARGET, changeOrigin: false },
      "/tiles": { target: CADDY_TARGET, changeOrigin: false },
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: true,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
});
