/**
 * dependency-cruiser configuration: the module graph rules of `design.md` sections 2 and 19.
 *
 * It runs in CI through `mise run boundaries` and rejects cycles and layer violations. It mirrors the element
 * policies of `eslint.config.js` (eslint-plugin-boundaries), which reports the same rules in the editor. When one
 * changes, the other changes in the same commit.
 *
 * Path patterns are relative to the repository root. Group matching (`$1`) ties a layer to itself in `pathNot`.
 */

/**
 * Alternatives (relative to `packages/engine/src/`) that name the pure engine modules.
 */
const PURE_SUFFIX =
  "(tiles|camera|budget|formats|stats)/|clock/(engine-clock|easing|animation-registry|frame-demand|tween)\\.ts$|resources/(registry|vram-lru|chunking|upload-queue)\\.ts$|picking/pick-table\\.ts$";

/**
 * Alternatives (relative to `packages/engine/src/`) that name the GPU and I/O adapter modules.
 */
const ADAPTER_SUFFIX =
  "(device|workers|log)/|clock/frame-loop\\.ts$|resources/(texture-pool|buffer-pool|error-scope|render-targets)\\.ts$|picking/pick-service\\.ts$";

/**
 * Regular expression matching the files of the pure engine modules.
 */
const PURE_PATH = `^packages/engine/src/(${PURE_SUFFIX})`;

/**
 * Regular expression matching the files that pure modules and layers may import: `core/` (except the composition root)
 * and the pure modules.
 */
const INNER_PATH = `^packages/engine/src/(core/(?!compose\\.ts$)|${PURE_SUFFIX})`;

/**
 * Exported as the dependency-cruiser configuration object.
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment:
        "Cycles make module initialisation order undefined and hide coupling. Break the cycle with core/ interfaces.",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-test-imports-in-production",
      severity: "error",
      comment: "Production code must not import test files.",
      from: { pathNot: "\\.test\\.ts$" },
      to: { path: "\\.test\\.ts$" },
    },
    {
      name: "web-only-engine-public-entry",
      severity: "error",
      comment: "apps/web imports @wowmap/engine through its public entry (index.ts) only.",
      from: { path: "^apps/web/src/" },
      to: { path: "^packages/engine/src/", pathNot: "^packages/engine/src/index\\.ts$" },
    },
    {
      name: "web-only-api-client-entry",
      severity: "error",
      comment: "apps/web imports @wowmap/api-client through its public entry (index.ts) only.",
      from: { path: "^apps/web/src/" },
      to: { path: "^packages/api-client/src/", pathNot: "^packages/api-client/src/index\\.ts$" },
    },
    {
      name: "web-no-server-code",
      severity: "error",
      comment: "apps/web never imports the API or the database folders.",
      from: { path: "^apps/web/src/" },
      to: { path: "^(api|db)/" },
    },
    {
      name: "engine-no-ui-or-api-client",
      severity: "error",
      comment: "The engine never imports the UI, the API client or the server.",
      from: { path: "^packages/engine/src/" },
      to: { path: "^(apps/|packages/api-client/|api/)" },
    },
    {
      name: "api-client-no-app-or-engine",
      severity: "error",
      comment: "The API client imports DTO types only; it never imports the UI, the engine or the server.",
      from: { path: "^packages/api-client/src/" },
      to: { path: "^(apps/|packages/engine/|api/)" },
    },
    {
      name: "engine-pure-imports-only-inner",
      severity: "error",
      comment: "Pure engine modules import only core/ and other pure modules (design.md section 2).",
      from: { path: PURE_PATH },
      to: { path: "^packages/engine/src/", pathNot: INNER_PATH },
    },
    {
      name: "engine-core-imports-only-inner",
      severity: "error",
      comment: "core/ interfaces import only pure modules and other core/ files.",
      from: { path: "^packages/engine/src/core/", pathNot: "^packages/engine/src/core/compose\\.ts$" },
      to: { path: "^packages/engine/src/", pathNot: INNER_PATH },
    },
    {
      name: "engine-adapters-imports-only-inner-and-adapters",
      severity: "error",
      comment: "GPU and I/O adapters import core/, pure modules and other adapters only.",
      from: {
        path: `^packages/engine/src/(${ADAPTER_SUFFIX})`,
      },
      to: {
        path: "^packages/engine/src/",
        pathNot: `${INNER_PATH}|^packages/engine/src/(${ADAPTER_SUFFIX})`,
      },
    },
    {
      name: "engine-layers-no-other-layers-or-adapters",
      severity: "error",
      comment:
        "A layer imports core/, pure modules and its own folder only. Layers never import another layer, " +
        "the device adapter or the composition root.",
      from: { path: "^packages/engine/src/layers/([^/]+)/" },
      to: {
        path: "^packages/engine/src/",
        pathNot: `${INNER_PATH}|^packages/engine/src/layers/$1/`,
      },
    },
    {
      name: "engine-compose-is-the-only-wiring",
      severity: "error",
      comment: "Only core/compose.ts, the public entry and unit tests may import the composition root.",
      from: { pathNot: "^packages/engine/src/(core/compose\\.ts|index\\.ts)$|\\.test\\.ts$" },
      to: { path: "^packages/engine/src/core/compose\\.ts$" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(node_modules|dist|target|coverage|\\.me)/" },
    includeOnly: "^(apps/web/src|packages/engine/src|packages/api-client/src|api/src)/",
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.base.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "types", "default"],
      extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"],
      mainFields: ["module", "main", "types"],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
