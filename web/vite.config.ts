import { execSync } from "node:child_process";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const API_TARGET = "http://127.0.0.1:3102";
const CADDY_TARGET = "http://127.0.0.1:3100";

/**
 * Resolve build-time git metadata from an environment variable or the git CLI, falling back to `"unknown"`.
 *
 * @param envValue - Optional override passed through the environment (e.g. Docker build args).
 * @param gitCommand - Git command executed when `envValue` is unset or blank.
 * @returns The resolved git value, or `"unknown"` outside a git checkout.
 */
function resolveGitMetadata(envValue: string | undefined, gitCommand: string): string {
  const trimmedEnv = envValue?.trim();
  if (trimmedEnv && trimmedEnv.length > 0) {
    return trimmedEnv;
  }
  try {
    const output = execSync(gitCommand, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output.length > 0 ? output : "unknown";
  } catch (error) {
    console.warn(`[vite] failed to run "${gitCommand}", falling back to "unknown":`, error);
    return "unknown";
  }
}

const gitCommit = resolveGitMetadata(process.env.GIT_COMMIT, "git rev-parse --short HEAD");
const gitBranch = resolveGitMetadata(process.env.GIT_BRANCH, "git rev-parse --abbrev-ref HEAD");

// Vendor chunks: MapLibre GL and the OpenTelemetry browser SDK change rarely, so they
// get their own long-cached files instead of living in the app entry chunk.
function vendorChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) {
    return undefined;
  }
  if (id.includes("/maplibre-gl/") || id.includes("/@maplibre/")) {
    return "maplibre";
  }
  if (id.includes("/@opentelemetry/")) {
    return "telemetry";
  }
  return undefined;
}

export default defineConfig({
  plugins: [svelte()],
  define: {
    __APP_GIT_COMMIT__: JSON.stringify(gitCommit),
    __APP_GIT_BRANCH__: JSON.stringify(gitBranch),
  },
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
    // The maplibre chunk is ~1 MB minified (~290 kB gzip) and the map is the first thing the
    // app shows, so it is loaded up front. The limit only flags growth beyond that.
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
});
