#!/usr/bin/env node
/**
 * Bundle budget for the web app shell (spec-delta requirements L4 and L7, `mise run bundle-size`).
 *
 * Reads the Vite build manifest (`<dist>/.vite/manifest.json`, written when `build.manifest` is enabled), follows the
 * static `imports` of every entry chunk (dynamic imports are not followed, so the lazy engine chunk is outside the shell),
 * and gzips each shell JavaScript file. The shell total must not exceed SHELL_BUDGET_BYTES, or the script exits 1.
 *
 * Usage: `node scripts/bundle-size.mjs [--dist <path>] [--json]`.
 * Dependencies: Node built-ins only.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/** Shell JavaScript budget, gzip: 150 KB, where 1 KB is 1024 bytes. */
export const SHELL_BUDGET_BYTES = 150 * 1024;

/** Lazy route panel chunk JavaScript budget, gzip: 30 KB, where 1 KB is 1024 bytes. */
export const ROUTE_CHUNK_BUDGET_BYTES = 30 * 1024;

/** Manifest `src` value identifying the lazy route panel entry chunk. */
export const ROUTE_PANEL_SRC = "src/lib/components/route/RoutePanel.svelte";

/** Path of the Vite manifest, relative to the build output directory. */
export const MANIFEST_RELATIVE_PATH = join(".vite", "manifest.json");

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIST = join(REPO_ROOT, "apps", "web", "dist");

/** Expected failure of the budget check or of its inputs. The message is printed as is. */
export class BundleCheckError extends Error {
  /**
   * Create a check error with a readable message.
   *
   * @param message - What went wrong, with the path or key that caused it.
   * @param options - Optional error options (for example the original `cause`).
   */
  constructor(message, options) {
    super(message, options);
    this.name = "BundleCheckError";
  }
}

/**
 * Parse the command line arguments.
 *
 * @param argv - Arguments after the script name (`process.argv.slice(2)`).
 * @returns The output directory, the JSON flag and the help flag.
 * @throws BundleCheckError when an option is unknown or `--dist` has no value.
 */
export function parseArgs(argv) {
  const options = { dist: DEFAULT_DIST, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--dist") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new BundleCheckError("--dist needs a path");
      }
      options.dist = resolve(value);
      index += 1;
    } else {
      throw new BundleCheckError(`unknown argument "${arg}"`);
    }
  }
  return options;
}

/**
 * Read and parse the Vite build manifest of a build output directory.
 *
 * @param distDir - Build output directory (for example `apps/web/dist`).
 * @returns The parsed manifest: a map from source key to chunk record.
 * @throws BundleCheckError when the manifest is missing or is not valid JSON.
 */
export function readManifest(distDir) {
  const path = join(distDir, MANIFEST_RELATIVE_PATH);
  if (!existsSync(path)) {
    throw new BundleCheckError(`manifest not found at ${path} (build the web app with build.manifest enabled)`);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new BundleCheckError(`manifest is not valid JSON: ${path}`, { cause: error });
  }
}

/**
 * Collect the manifest keys of the shell: every entry chunk and everything it imports statically, transitively.
 *
 * @param manifest - Parsed Vite manifest.
 * @returns The set of manifest keys that belong to the shell.
 * @throws BundleCheckError when no entry chunk exists or an import names a key the manifest does not contain.
 */
export function shellKeys(manifest) {
  const entries = Object.keys(manifest).filter((key) => manifest[key].isEntry === true);
  if (entries.length === 0) {
    throw new BundleCheckError("manifest has no entry chunk (isEntry)");
  }
  const keys = new Set();
  const pending = [...entries];
  while (pending.length > 0) {
    const key = pending.pop();
    if (keys.has(key)) {
      continue;
    }
    const chunk = manifest[key];
    if (chunk === undefined) {
      throw new BundleCheckError(`manifest references unknown chunk "${key}"`);
    }
    keys.add(key);
    for (const next of chunk.imports ?? []) {
      pending.push(next);
    }
  }
  return keys;
}

/**
 * Collect the manifest keys of the lazy route chunk: the manifest key whose `src` is `ROUTE_PANEL_SRC` and its static
 * imports transitively, minus the shell keys.
 *
 * @param manifest - Parsed Vite manifest.
 * @returns The set of manifest keys that belong to the route chunk.
 * @throws BundleCheckError when no key has `src === ROUTE_PANEL_SRC` or an import names an unknown key.
 */
export function routeChunkKeys(manifest) {
  const entryKeys = Object.keys(manifest).filter((key) => manifest[key].src === ROUTE_PANEL_SRC);
  if (entryKeys.length === 0) {
    throw new BundleCheckError(`route chunk not found: ${ROUTE_PANEL_SRC}`);
  }
  const shell = shellKeys(manifest);
  const visited = new Set();
  const keys = new Set();
  const pending = [...entryKeys];
  while (pending.length > 0) {
    const key = pending.pop();
    if (visited.has(key)) {
      continue;
    }
    const chunk = manifest[key];
    if (chunk === undefined) {
      throw new BundleCheckError(`manifest references unknown chunk "${key}"`);
    }
    visited.add(key);
    if (!shell.has(key)) {
      keys.add(key);
    }
    for (const next of chunk.imports ?? []) {
      pending.push(next);
    }
  }
  return keys;
}

/**
 * Measure one built file: its size as written and its gzip size at level 9.
 *
 * @param distDir - Build output directory.
 * @param file - File path relative to `distDir`, as the manifest gives it.
 * @returns Raw and gzip sizes in bytes.
 * @throws BundleCheckError when the file does not exist.
 */
export function measureFile(distDir, file) {
  const path = join(distDir, file);
  if (!existsSync(path)) {
    throw new BundleCheckError(`manifest lists a missing file: ${path}`);
  }
  const raw = readFileSync(path);
  return { rawBytes: raw.length, gzipBytes: gzipSync(raw, { level: 9 }).length };
}

/**
 * Build the budget report for a build output directory.
 *
 * @param distDir - Build output directory (for example `apps/web/dist`).
 * @returns The report: `ok`, the budget, the shell totals, the lazy totals, every JS chunk and the shell CSS files.
 * @throws BundleCheckError when the manifest or a file it lists is missing or invalid.
 */
export function buildReport(distDir) {
  const manifest = readManifest(distDir);
  const shell = shellKeys(manifest);
  const route = routeChunkKeys(manifest);
  const chunks = [];
  const shellCss = [];

  for (const [key, chunk] of Object.entries(manifest)) {
    const inShell = shell.has(key);
    if (inShell) {
      for (const css of chunk.css ?? []) {
        shellCss.push({ file: css, ...measureFile(distDir, css) });
      }
    }
    if (typeof chunk.file !== "string" || !chunk.file.endsWith(".js")) {
      continue;
    }
    chunks.push({
      key,
      file: chunk.file,
      role: inShell ? "shell" : route.has(key) ? "route" : "lazy",
      ...measureFile(distDir, chunk.file),
    });
  }

  chunks.sort((a, b) => b.gzipBytes - a.gzipBytes);
  const shellChunks = chunks.filter((chunk) => chunk.role === "shell");
  const routeChunks = chunks.filter((chunk) => chunk.role === "route");
  const lazyChunks = chunks.filter((chunk) => chunk.role === "lazy");
  const shellGzip = sum(shellChunks, "gzipBytes");
  const routeGzip = sum(routeChunks, "gzipBytes");
  const shellOk = shellGzip <= SHELL_BUDGET_BYTES;
  const routeOk = routeGzip <= ROUTE_CHUNK_BUDGET_BYTES;

  return {
    ok: shellOk && routeOk,
    budgetBytes: SHELL_BUDGET_BYTES,
    shell: {
      ok: shellOk,
      gzipBytes: shellGzip,
      rawBytes: sum(shellChunks, "rawBytes"),
      files: shellChunks.map((chunk) => chunk.file),
    },
    route: {
      ok: routeOk,
      budgetBytes: ROUTE_CHUNK_BUDGET_BYTES,
      keys: routeChunks.map((chunk) => chunk.key),
      files: routeChunks.map((chunk) => chunk.file),
      gzipBytes: routeGzip,
      rawBytes: sum(routeChunks, "rawBytes"),
    },
    lazy: {
      gzipBytes: sum(lazyChunks, "gzipBytes"),
      rawBytes: sum(lazyChunks, "rawBytes"),
    },
    css: shellCss,
    chunks,
  };
}

/**
 * Sum one numeric field over a list of records.
 *
 * @param records - Records to sum.
 * @param field - Name of the numeric field.
 * @returns The total, 0 for an empty list.
 */
function sum(records, field) {
  return records.reduce((total, record) => total + record[field], 0);
}

/**
 * Format a byte count as kilobytes with one decimal (1 KB is 1024 bytes).
 *
 * @param bytes - Size in bytes.
 * @returns Text such as `12.3 KB`.
 */
function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Render a report as the human-readable table printed by default.
 *
 * @param report - Report from `buildReport`.
 * @returns Multi-line text ending with a newline.
 */
export function formatTable(report) {
  const lines = [`Shell JavaScript budget (gzip): ${kb(report.budgetBytes)}`];
  for (const chunk of report.chunks) {
    lines.push(
      `  ${chunk.role.padEnd(6)} ${chunk.file.padEnd(40)} ${kb(chunk.gzipBytes).padStart(10)} gzip (${kb(chunk.rawBytes)} raw)`,
    );
  }
  for (const css of report.css) {
    lines.push(`  css    ${css.file.padEnd(40)} ${kb(css.gzipBytes).padStart(10)} gzip (not budgeted)`);
  }
  lines.push(
    `Shell total: ${kb(report.shell.gzipBytes)} of ${kb(report.budgetBytes)} ${report.shell.ok ? "PASS" : "FAIL"}`,
  );
  lines.push(
    `Route chunk total: ${kb(report.route.gzipBytes)} of ${kb(report.route.budgetBytes)} ${report.route.ok ? "PASS" : "FAIL"}`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Run the check from the command line.
 *
 * @param argv - Arguments after the script name.
 * @returns Process exit code: 0 when the shell and route chunks are within budget, 1 when the shell is over.
 * @throws BundleCheckError when the arguments or build output are invalid, or when the route chunk exceeds its budget.
 */
export function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write("Usage: node scripts/bundle-size.mjs [--dist <path>] [--json]\n");
    return 0;
  }
  const report = buildReport(options.dist);
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatTable(report));
  if (!report.route.ok) {
    const names = report.route.files.join(", ") || ROUTE_PANEL_SRC;
    throw new BundleCheckError(
      `route chunk (${names}) exceeds budget: ${kb(report.route.gzipBytes)} of ${kb(report.route.budgetBytes)}`,
    );
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`bundle-size: ${error instanceof Error ? error.message : String(error)}\n`);
    if (!(error instanceof BundleCheckError) && error instanceof Error && error.stack) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = 1;
  }
}
