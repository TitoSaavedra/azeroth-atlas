#!/usr/bin/env node
/**
 * Import log viewer server (Node.js built-ins only).
 *
 * Serves the single-page UI from `public/` and three JSON endpoints over a directory of JSONL logs:
 * `GET /api/files`, `GET /api/logs?file&offset&limit` and `GET /api/search?file&q&limit&regex&level`.
 *
 * Usage: `node tools/log-viewer/server.mjs [--dir .me/logs] [--port 5175] [--host 127.0.0.1]`.
 */

import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { levelAtLeast, makeMatcher } from "./public/shared.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const LOG_EXTENSIONS = new Set([".log", ".jsonl", ".txt"]);
const MAX_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_POLL_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_LINES = 400_000;
const MAX_SEARCH_BYTES = 64 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

/**
 * Parse the small set of supported flags.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @returns {{dir: string|undefined, port: number|undefined, host: string|undefined}} Parsed options.
 */
function parseArgs(argv) {
  const options = { dir: undefined, port: undefined, host: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--dir" && next !== undefined) {
      options.dir = next;
      index += 1;
    } else if (arg === "--port" && next !== undefined) {
      options.port = Number(next);
      index += 1;
    } else if (arg === "--host" && next !== undefined) {
      options.host = next;
      index += 1;
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const logDir = path.resolve(options.dir ?? path.join(HERE, "..", "..", ".me", "logs"));
const port = Number.isFinite(options.port) ? options.port : 5175;
const host = options.host ?? "127.0.0.1";

/**
 * Send a JSON response.
 *
 * @param {import("node:http").ServerResponse} response - Response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable body.
 * @returns {void}
 */
function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

/**
 * Send a plain-text error.
 *
 * @param {import("node:http").ServerResponse} response - Response.
 * @param {number} status - HTTP status.
 * @param {string} message - Error message.
 * @returns {void}
 */
function sendError(response, status, message) {
  sendJson(response, status, { error: message });
}

/**
 * Resolve a requested file name inside the log directory.
 *
 * @param {string} name - File name from the query string.
 * @returns {string|null} Absolute path, or null when the name is not a simple file in the log directory.
 */
function resolveLogFile(name) {
  if (typeof name !== "string" || name.length === 0) {
    return null;
  }
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    return null;
  }
  if (!LOG_EXTENSIONS.has(path.extname(name).toLowerCase())) {
    return null;
  }
  return path.join(logDir, name);
}

/**
 * List the log files, newest first.
 *
 * @returns {Promise<Array<{name: string, size: number, mtimeMs: number}>>} File entries.
 */
async function listFiles() {
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !LOG_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    try {
      const info = await stat(path.join(logDir, entry.name));
      files.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // The file disappeared between readdir and stat; skip it.
    }
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return files;
}

/**
 * Read the last bytes of a file as complete lines.
 *
 * @param {string} file - Absolute path.
 * @param {number} limitBytes - Maximum bytes to read.
 * @returns {Promise<{lines: string[], offset: number, size: number}>} Lines and the offset after the last line.
 */
async function readTail(file, limitBytes) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const size = info.size;
    const start = Math.max(0, size - Math.min(limitBytes, MAX_TAIL_BYTES));
    const length = size - start;
    const buffer = Buffer.alloc(length);
    if (length > 0) {
      await handle.read(buffer, 0, length, start);
    }
    let text = buffer.toString("utf8");
    if (start > 0) {
      const firstBreak = text.indexOf("\n");
      text = firstBreak >= 0 ? text.slice(firstBreak + 1) : "";
    }
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return { lines, offset: size, size };
  } finally {
    await handle.close();
  }
}

/**
 * Read complete lines from a byte offset.
 *
 * @param {string} file - Absolute path.
 * @param {number} offset - Byte offset to start at.
 * @returns {Promise<{lines: string[], offset: number, size: number, reset: boolean}>} New lines and the next offset.
 */
async function readFrom(file, offset) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const size = info.size;
    if (offset > size) {
      return { lines: [], offset: 0, size, reset: true };
    }
    const length = size - offset;
    if (length <= 0) {
      return { lines: [], offset, size, reset: false };
    }
    const readLength = Math.min(length, MAX_POLL_BYTES);
    const buffer = Buffer.alloc(readLength);
    await handle.read(buffer, 0, readLength, offset);
    const lastBreak = buffer.lastIndexOf(0x0a);
    if (lastBreak < 0) {
      return { lines: [], offset, size, reset: false };
    }
    const complete = buffer.subarray(0, lastBreak).toString("utf8");
    const lines = complete.split("\n");
    return { lines, offset: offset + lastBreak + 1, size, reset: false };
  } finally {
    await handle.close();
  }
}

/**
 * Search a file line by line.
 *
 * @param {string} file - Absolute path.
 * @param {object} params - Search parameters.
 * @param {string} params.query - Literal text or a `/pattern/flags` expression.
 * @param {boolean} params.regex - Force regular-expression mode.
 * @param {string} params.level - Minimum level (empty to disable).
 * @param {number} params.limit - Maximum matches.
 * @returns {Promise<{matches: Array<{line: number, text: string}>, truncated: boolean, scanned: number}>} Matches.
 */
async function searchFile(file, { query, regex, level, limit }) {
  const effective = regex && !query.startsWith("/") ? `/${query}/i` : query;
  const matcher = makeMatcher(effective);
  const matches = [];
  let scanned = 0;
  let bytes = 0;
  let truncated = false;
  const reader = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  for await (const line of reader) {
    scanned += 1;
    bytes += Buffer.byteLength(line) + 1;
    if (scanned > MAX_SEARCH_LINES || bytes > MAX_SEARCH_BYTES) {
      truncated = true;
      break;
    }
    const parsed = safeParse(line);
    const recordLevel = typeof parsed?.level === "string" ? parsed.level.toLowerCase() : "info";
    if (level !== "" && !levelAtLeast(recordLevel, level)) {
      continue;
    }
    if (!matcher({ raw: line })) {
      continue;
    }
    matches.push({ line: scanned, text: line });
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
  }
  reader.close();
  return { matches, truncated, scanned };
}

/**
 * Parse a JSON line without throwing.
 *
 * @param {string} line - Raw line.
 * @returns {object|null} Parsed object, or null when the line is not JSON.
 */
function safeParse(line) {
  if (!line.startsWith("{")) {
    return null;
  }
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

/**
 * Serve a static file from `public/`.
 *
 * @param {import("node:http").ServerResponse} response - Response.
 * @param {string} pathname - URL path.
 * @returns {Promise<void>} Resolves when the response is sent.
 */
async function serveStatic(response, pathname) {
  const name = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (name.includes("..") || name.includes("\\")) {
    sendError(response, 400, "invalid path");
    return;
  }
  const file = path.join(PUBLIC_DIR, name);
  try {
    const body = await stat(file);
    if (!body.isFile()) {
      throw new Error("not a file");
    }
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    createReadStream(file).pipe(response);
  } catch {
    sendError(response, 404, `not found: ${name}`);
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
  try {
    if (url.pathname === "/api/files") {
      sendJson(response, 200, { dir: logDir, files: await listFiles() });
      return;
    }

    if (url.pathname === "/api/logs") {
      const file = resolveLogFile(url.searchParams.get("file") ?? "");
      if (file === null) {
        sendError(response, 400, "a simple log file name is required");
        return;
      }
      const rawOffset = url.searchParams.get("offset");
      if (rawOffset === null) {
        const limit = Number(url.searchParams.get("limit") ?? MAX_TAIL_BYTES);
        sendJson(response, 200, await readTail(file, Number.isFinite(limit) ? limit : MAX_TAIL_BYTES));
        return;
      }
      const offset = Number(rawOffset);
      if (!Number.isFinite(offset) || offset < 0) {
        sendError(response, 400, "offset must be a non-negative number");
        return;
      }
      sendJson(response, 200, await readFrom(file, offset));
      return;
    }

    if (url.pathname === "/api/search") {
      const file = resolveLogFile(url.searchParams.get("file") ?? "");
      if (file === null) {
        sendError(response, 400, "a simple log file name is required");
        return;
      }
      const query = url.searchParams.get("q") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? 500);
      const result = await searchFile(file, {
        query,
        regex: url.searchParams.get("regex") === "1",
        level: url.searchParams.get("level") ?? "",
        limit: Number.isFinite(limit) ? Math.max(1, Math.min(5000, limit)) : 500,
      });
      sendJson(response, 200, result);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      sendError(response, 404, "unknown endpoint");
      return;
    }

    await serveStatic(response, url.pathname);
  } catch (error) {
    sendError(response, 500, error instanceof Error ? error.message : String(error));
  }
});

server.listen(port, host, () => {
  console.log(`log viewer: http://${host}:${port}`);
  console.log(`log dir:    ${logDir}`);
});
