#!/usr/bin/env node
/**
 * Import log viewer command line.
 *
 * Commands:
 *   files                       list the logs in the directory, newest first
 *   tail [n]                    print the last n lines (default 40) of the selected log
 *   search <pattern>            print matching lines as `file:line: text`
 *   progress                    summarise the current phase, ETA, pages, steps and counters
 *
 * Flags: `--dir PATH`, `--file NAME`, `--limit N`, `--regex`, `--level LEVEL`, `--json`.
 * Without `--file`, the newest log in the directory is used.
 */

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import {
  formatBytes,
  formatDuration,
  levelAtLeast,
  makeMatcher,
  parseLine,
  ProgressTracker,
} from "./public/shared.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG_EXTENSIONS = new Set([".log", ".jsonl", ".txt"]);

/**
 * Parse the command line.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @returns {object} Parsed command, positionals and flags.
 */
function parseArgs(argv) {
  const flags = {
    dir: path.join(HERE, "..", "..", ".me", "logs"),
    file: null,
    limit: null,
    regex: false,
    level: "",
    json: false,
  };
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--dir" && next !== undefined) {
      flags.dir = next;
      index += 1;
    } else if (arg === "--file" && next !== undefined) {
      flags.file = next;
      index += 1;
    } else if (arg === "--limit" && next !== undefined) {
      flags.limit = Number(next);
      index += 1;
    } else if (arg === "--level" && next !== undefined) {
      flags.level = next;
      index += 1;
    } else if (arg === "--regex") {
      flags.regex = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals, command: positionals[0] ?? "files" };
}

const { flags, positionals, command } = parseArgs(process.argv.slice(2));
const logDir = path.resolve(flags.dir);

/**
 * List the log files in the directory, newest first.
 *
 * @returns {Promise<Array<{name: string, size: number, mtimeMs: number}>>} File entries.
 */
async function listFiles() {
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`cannot read log directory ${logDir}: ${error.message}`);
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !LOG_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    const info = await stat(path.join(logDir, entry.name));
    files.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return files;
}

/**
 * Pick the file to read: `--file`, or the newest log.
 *
 * @returns {Promise<string>} Absolute path.
 */
async function resolveFile() {
  if (flags.file !== null) {
    if (flags.file.includes("/") || flags.file.includes("\\")) {
      throw new Error("--file must be a simple name inside the log directory");
    }
    return path.join(logDir, flags.file);
  }
  const files = await listFiles();
  if (files.length === 0) {
    throw new Error(`no logs in ${logDir}`);
  }
  return path.join(logDir, files[0].name);
}

/**
 * Yield the lines of a file.
 *
 * @param {string} file - Absolute path.
 * @returns {AsyncGenerator<string>} Lines without their newline.
 */
async function* readLines(file) {
  const reader = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of reader) {
    yield line;
  }
}

/**
 * Print the last n lines.
 *
 * @param {string} file - Absolute path.
 * @param {number} count - Number of lines.
 * @returns {Promise<void>} Resolves when printed.
 */
async function tail(file, count) {
  const buffer = [];
  for await (const line of readLines(file)) {
    buffer.push(line);
    if (buffer.length > count) {
      buffer.shift();
    }
  }
  for (const line of buffer) {
    console.log(line);
  }
}

/**
 * Search a file and print matches.
 *
 * @param {string} file - Absolute path.
 * @param {string} pattern - Literal text or `/regex/` expression.
 * @returns {Promise<void>} Resolves when printed.
 */
async function search(file, pattern) {
  const matcher = makeMatcher(pattern);
  const limit = Number.isFinite(flags.limit) ? flags.limit : 500;
  const name = path.basename(file);
  let printed = 0;
  let scanned = 0;
  for await (const line of readLines(file)) {
    scanned += 1;
    const record = parseLine(line, scanned);
    if (flags.level !== "" && !levelAtLeast(record.level, flags.level)) {
      continue;
    }
    if (!matcher(record) && !(flags.regex && line.includes(pattern))) {
      continue;
    }
    if (flags.json) {
      console.log(JSON.stringify(record));
    } else {
      console.log(`${name}:${scanned}: ${line}`);
    }
    printed += 1;
    if (printed >= limit) {
      console.error(`stopped after ${limit} matches (use --limit to change it)`);
      break;
    }
  }
  if (printed === 0) {
    console.error(`no matches for ${JSON.stringify(pattern)} in ${name}`);
    process.exitCode = 1;
  }
}

/**
 * Print the aggregated progress of a file.
 *
 * @param {string} file - Absolute path.
 * @returns {Promise<void>} Resolves when printed.
 */
async function progress(file) {
  const tracker = new ProgressTracker();
  let scanned = 0;
  for await (const line of readLines(file)) {
    scanned += 1;
    tracker.apply(parseLine(line, scanned));
  }
  const snapshot = tracker.snapshot();
  if (flags.json) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  const name = path.basename(file);
  const run = snapshot.command ?? "run";
  const maps = snapshot.mapIds === null ? "" : ` (maps ${snapshot.mapIds.join(", ")})`;
  console.log(`${name}: ${run}${maps}`);
  console.log(`elapsed: ${formatDuration(snapshot.elapsedMs)}`);
  if (snapshot.phase !== null) {
    const phase = snapshot.phase;
    const percent = phase.percent === null ? "?" : phase.percent.toFixed(1);
    const rate = phase.ratePerMinute === null ? "" : ` · ${Math.round(phase.ratePerMinute)}/min`;
    console.log(`phase:   ${phase.label} ${phase.done}/${phase.total} (${percent}%)${rate}`);
  }
  if (snapshot.pages.written > 0) {
    const total = snapshot.pages.total ?? "?";
    console.log(
      `pages:   ${snapshot.pages.written}/${total}, ${formatBytes(snapshot.pages.bytes)}`,
    );
  }
  const running = snapshot.steps.filter((step) => step.status === "running");
  if (running.length > 0) {
    console.log(`running: ${running.map((step) => step.name).join(", ")}`);
  }
  for (const step of snapshot.steps) {
    if (step.durationMs !== null && step.name !== "import.run") {
      console.log(`  ${step.status.padEnd(7)} ${step.name} ${formatDuration(step.durationMs)}`);
    }
  }
  if (snapshot.summary !== null) {
    console.log(`summary: ${snapshot.summary.event} ${JSON.stringify(snapshot.summary.fields)}`);
  }
  console.log(
    `counts:  ${snapshot.counts.lines} lines, ${snapshot.counts.warnings} warnings, ${snapshot.counts.errors} errors`,
  );
}

try {
  if (command === "files") {
    const files = await listFiles();
    for (const file of files) {
      const date = new Date(file.mtimeMs).toISOString().replace("T", " ").slice(0, 19);
      console.log(`${file.name.padEnd(32)} ${formatBytes(file.size).padStart(9)}  ${date}`);
    }
    if (files.length === 0) {
      console.error(`no logs in ${logDir}`);
      process.exitCode = 1;
    }
  } else if (command === "tail") {
    const count = Number(positionals[1] ?? 40);
    await tail(await resolveFile(), Number.isFinite(count) ? Math.max(1, count) : 40);
  } else if (command === "search") {
    const pattern = positionals.slice(1).join(" ");
    if (pattern === "") {
      throw new Error('usage: cli.mjs search <pattern> [--file NAME] [--level warn] [--limit N] [--regex]');
    }
    await search(await resolveFile(), pattern);
  } else if (command === "progress") {
    await progress(await resolveFile());
  } else {
    throw new Error(`unknown command ${command} (use files, tail, search or progress)`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
