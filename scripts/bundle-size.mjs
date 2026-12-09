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
      role: inShell ? "shell" : "lazy",
      ...measureFile(distDir, chunk.file),
    });
  }

  chunks.sort((a, b) => b.gzipBytes - a.gzipBytes);
  const shellChunks = chunks.filter((chunk) => chunk.role === "shell");
  const lazyChunks = chunks.filter((chunk) => chunk.role === "lazy");
  const shellGzip = sum(shellChunks, "gzipBytes");

  return {
    ok: shellGzip <= SHELL_BUDGET_BYTES,
    budgetBytes: SHELL_BUDGET_BYTES,
    shell: {
      gzipBytes: shellGzip,
      rawBytes: sum(shellChunks, "rawBytes"),
      files: shellChunks.map((chunk) => chunk.file),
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
    `Shell total: ${kb(report.shell.gzipBytes)} of ${kb(report.budgetBytes)} ${report.ok ? "PASS" : "FAIL"}`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Run the check from the command line.
 *
 * @param argv - Arguments after the script name.
 * @returns Process exit code: 0 when the shell is within budget, 1 when it is over.
 * @throws BundleCheckError when the arguments or the build output are invalid.
 */
export function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write("Usage: node scripts/bundle-size.mjs [--dist <path>] [--json]\n");
    return 0;
  }
  const report = buildReport(options.dist);
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatTable(report));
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
