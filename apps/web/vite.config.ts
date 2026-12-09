import { execSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";

/** API served by the Hono container on the host (`docs/urls.md`). */
const API_TARGET = "http://127.0.0.1:3102";

/**
 * Caddy container that serves the tile volume (`/tiles/*`) in development. Caddy uses HTTPS with its local CA, so the
 * proxy accepts its certificate (`secure: false`, loopback only).
 */
const TILES_TARGET = "https://127.0.0.1:3100";

/**
 * Cross-origin isolation headers. They enable `SharedArrayBuffer` in development exactly as in production
 * (`design.md` section 17), so the dev server and the Caddy bundle behave the same.
 */
const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
} as const;

/**
 * Resolve build-time git metadata from an environment variable or the git CLI, falling back to `"unknown"`.
 *
 * @param envValue - Optional override passed through the environment (for example Docker build args).
 * @param gitCommand - Git command run when `envValue` is unset or blank.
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

const proxy = {
  "/api": { target: API_TARGET, changeOrigin: false },
  "/tiles": { target: TILES_TARGET, changeOrigin: false, secure: false },
};

export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL("./src/lib", import.meta.url)),
    },
  },
  define: {
    __APP_GIT_COMMIT__: JSON.stringify(gitCommit),
    __APP_GIT_BRANCH__: JSON.stringify(gitBranch),
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    headers: { ...ISOLATION_HEADERS },
    proxy,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    headers: { ...ISOLATION_HEADERS },
    proxy,
  },
  build: {
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: true,
    // scripts/bundle-size.mjs reads dist/.vite/manifest.json to size each chunk.
    manifest: true,
    rolldownOptions: {
      output: {
        // The engine is a separate lazily imported chunk (spec L1). Naming it keeps the bundle report readable.
        codeSplitting: {
          groups: [{ name: "engine", test: /[\\/]packages[\\/]engine[\\/]/, entriesAware: true }],
        },
      },
    },
  },
});
