#!/usr/bin/env node
/**
 * Query the OpenTelemetry Collector's JSON lines in `.me/traces/` (`mise run traces`).
 *
 * The collector's file exporter writes one OTLP/JSON export request per line, for spans (`traces.jsonl`) and log
 * records (`logs.jsonl`). This script flattens them into one record per span or log, filters them and prints them
 * oldest first, either as text or as a JSON array.
 *
 * Usage: `node scripts/traces.mjs [--trace <id>] [--service <name>] [--level <debug|info|warn|error>]
 *         [--text <substring>] [--since <time>] [--until <time>] [--limit <n>] [--json] [--dir <path>]`
 *   - `--trace` takes a full trace id or a prefix of at least 8 hex characters.
 *   - `--level` is a minimum: `warn` shows warn and error records. Spans are `info`, or `error` when their status is error.
 *   - `--since` and `--until` take an ISO 8601 time or a duration back from now (`15m`, `2h`, `1d`).
 *   - `--limit` keeps the newest N matches (default 200).
 *
 * Dependencies: Node built-ins only.
 */
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

/** Default trace directory: the gitignored `.me/traces` at the repository root. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_TRACE_DIR = join(REPO_ROOT, ".me", "traces");

/** Default number of matches printed. */
export const DEFAULT_LIMIT = 200;

/** Levels in ascending order of severity. */
const LEVELS = ["debug", "info", "warn", "error"];

/** Milliseconds per duration unit accepted by `--since` and `--until`. */
const DURATION_UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Bad command line usage. Exits with code 2. */
export class UsageError extends Error {
  /**
   * Create a usage error with a readable message.
   *
   * @param message - What was wrong with the arguments.
   */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Parse the command line arguments into query options.
 *
 * @param argv - Arguments after the script name (`process.argv.slice(2)`).
 * @param now - Reference time in milliseconds, used by relative `--since` and `--until` values.
 * @returns The normalised query: filters as absolute times or values, output format, limit and directory.
 * @throws UsageError when an option is unknown, lacks a value, or holds an invalid value.
 */
export function parseArgs(argv, now = Date.now()) {
  const options = {
    traceId: undefined,
    service: undefined,
    level: undefined,
    text: undefined,
    sinceMs: undefined,
    untilMs: undefined,
    limit: DEFAULT_LIMIT,
    json: false,
    dir: DEFAULT_TRACE_DIR,
    help: false,
  };
  const valueOf = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--trace": {
        const value = valueOf(index, flag).toLowerCase();
        if (!/^[0-9a-f]{8,32}$/.test(value)) {
          throw new UsageError("--trace needs a hex trace id (at least 8 characters)");
        }
        options.traceId = value;
        index += 1;
        break;
      }
      case "--service":
        options.service = valueOf(index, flag);
        index += 1;
        break;
      case "--level": {
        const value = valueOf(index, flag).toLowerCase();
        if (!LEVELS.includes(value)) {
          throw new UsageError(`--level must be one of ${LEVELS.join(", ")}`);
        }
        options.level = value;
        index += 1;
        break;
      }
      case "--text":
        options.text = valueOf(index, flag).toLowerCase();
        index += 1;
        break;
      case "--since":
        options.sinceMs = parseTimeArgument(valueOf(index, flag), flag, now);
        index += 1;
        break;
      case "--until":
        options.untilMs = parseTimeArgument(valueOf(index, flag), flag, now);
        index += 1;
        break;
      case "--limit": {
        const value = Number(valueOf(index, flag));
        if (!Number.isInteger(value) || value < 1) {
          throw new UsageError("--limit needs a positive integer");
        }
        options.limit = value;
        index += 1;
        break;
      }
      case "--dir":
        options.dir = resolve(valueOf(index, flag));
        index += 1;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new UsageError(`unknown argument "${flag}"`);
    }
  }
  return options;
}

/**
 * Parse a time argument: an ISO 8601 timestamp or a duration back from `now` (`15m`, `2h`, `1d`, `30s`).
 *
 * @param value - Raw argument value.
 * @param flag - Option name, used in the error message.
 * @param now - Reference time in milliseconds.
 * @returns The time in milliseconds since the epoch.
 * @throws UsageError when the value is neither a duration nor a parsable timestamp.
 */
export function parseTimeArgument(value, flag, now) {
  const duration = /^(\d+)([smhd])$/.exec(value);
  if (duration) {
    return now - Number(duration[1]) * DURATION_UNITS[duration[2]];
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new UsageError(`${flag} needs an ISO 8601 time or a duration such as 15m, 2h or 1d`);
  }
  return parsed;
}

/**
 * Normalise an OTLP/JSON trace or span id to lowercase hex. Accepts hex (the OTLP/JSON form) and base64 (older exporters).
 *
 * @param value - Raw id from the record, or an empty value.
 * @returns Lowercase hex id, or an empty string when the record has no id.
 */
export function normalizeId(value) {
  if (typeof value !== "string" || value.length === 0) {
    return "";
  }
  if (/^[0-9a-fA-F]+$/.test(value) && (value.length === 32 || value.length === 16)) {
    return value.toLowerCase();
  }
  return Buffer.from(value, "base64").toString("hex");
}

/**
 * Convert one OTLP/JSON `AnyValue` into a plain JavaScript value.
 *
 * @param value - `AnyValue` object such as `{ stringValue: "x" }` or `{ intValue: "3" }`.
 * @returns The plain value (string, number, boolean, array, object or null).
 */
export function plainValue(value) {
  if (value === null || typeof value !== "object") {
    return value ?? null;
  }
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("boolValue" in value) return Boolean(value.boolValue);
  if ("bytesValue" in value) return value.bytesValue;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(plainValue);
  if ("kvlistValue" in value) return attributesToObject(value.kvlistValue.values ?? []);
  return null;
}

/**
 * Convert an OTLP attribute list (`[{ key, value }]`) into a plain object.
 *
 * @param attributes - Attribute list from a resource, span or log record.
 * @returns Object mapping each attribute key to its plain value; empty when there are none.
 */
export function attributesToObject(attributes) {
  const out = {};
  for (const attribute of attributes ?? []) {
    if (typeof attribute?.key === "string") {
      out[attribute.key] = plainValue(attribute.value);
    }
  }
  return out;
}

/**
 * Map an OTLP log severity (text or number) to one of `debug`, `info`, `warn` or `error`.
 *
 * @param severityText - `severityText` of the log record, may be empty.
 * @param severityNumber - `severityNumber` of the log record (1 to 24), may be 0 or missing.
 * @returns The level name.
 */
export function logLevel(severityText, severityNumber) {
  const text = String(severityText ?? "").toLowerCase();
  if (text.startsWith("warn")) return "warn";
  if (text.startsWith("err") || text === "fatal") return "error";
  if (text === "info") return "info";
  if (text === "debug" || text === "trace") return "debug";
  const number = Number(severityNumber ?? 0);
  if (number >= 17) return "error";
  if (number >= 13) return "warn";
  if (number >= 9) return "info";
  return "debug";
}

/**
 * Convert an OTLP nanosecond timestamp (a decimal string) into milliseconds since the epoch.
 *
 * @param nanos - Decimal string or number of nanoseconds; `"0"` or missing means no time.
 * @returns Milliseconds since the epoch, or `null` when the timestamp is absent.
 */
export function nanosToMs(nanos) {
  if (nanos === undefined || nanos === null || nanos === "" || nanos === "0" || nanos === 0) {
    return null;
  }
  return Number(BigInt(nanos) / 1_000_000n);
}

/**
 * Flatten one JSON line of the collector output into normalised records (one per span or log record).
 *
 * @param line - One JSON object from `traces.jsonl` or `logs.jsonl`.
 * @param file - File name, kept on each record for the output.
 * @returns The records found on the line; empty when the line holds neither spans nor logs.
 * @throws SyntaxError when the line is not valid JSON.
 */
export function flattenLine(line, file) {
  const payload = JSON.parse(line);
  const records = [];

  for (const resourceSpans of payload.resourceSpans ?? []) {
    const resource = attributesToObject(resourceSpans.resource?.attributes);
    for (const scope of resourceSpans.scopeSpans ?? resourceSpans.instrumentationLibrarySpans ?? []) {
      for (const span of scope.spans ?? []) {
        const startMs = nanosToMs(span.startTimeUnixNano);
        const endMs = nanosToMs(span.endTimeUnixNano);
        const isError = span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR";
        records.push({
          kind: "span",
          file,
          timeMs: startMs,
          level: isError ? "error" : "info",
          service: String(resource["service.name"] ?? "unknown"),
          traceId: normalizeId(span.traceId),
          spanId: normalizeId(span.spanId),
          parentSpanId: normalizeId(span.parentSpanId),
          name: String(span.name ?? ""),
          durationMs: startMs !== null && endMs !== null ? endMs - startMs : null,
          attributes: attributesToObject(span.attributes),
        });
      }
    }
  }

  for (const resourceLogs of payload.resourceLogs ?? []) {
    const resource = attributesToObject(resourceLogs.resource?.attributes);
    for (const scope of resourceLogs.scopeLogs ?? resourceLogs.instrumentationLibraryLogs ?? []) {
      for (const log of scope.logRecords ?? []) {
        const timeMs = nanosToMs(log.timeUnixNano) ?? nanosToMs(log.observedTimeUnixNano);
        const body = plainValue(log.body);
        records.push({
          kind: "log",
          file,
          timeMs,
          level: logLevel(log.severityText, log.severityNumber),
          service: String(resource["service.name"] ?? "unknown"),
          traceId: normalizeId(log.traceId),
          spanId: normalizeId(log.spanId),
          parentSpanId: "",
          name: typeof body === "string" ? body : JSON.stringify(body),
          durationMs: null,
          attributes: attributesToObject(log.attributes),
        });
      }
    }
  }
  return records;
}

/**
 * Decide whether a record matches every filter of the query.
 *
 * @param record - Normalised record from `flattenLine`.
 * @param options - Parsed options from `parseArgs`.
 * @returns `true` when the record passes every filter that is set.
 */
export function matches(record, options) {
  if (options.traceId && !record.traceId.startsWith(options.traceId)) return false;
  if (options.service && record.service !== options.service) return false;
  if (options.level && LEVELS.indexOf(record.level) < LEVELS.indexOf(options.level)) return false;
  if (options.sinceMs !== undefined && (record.timeMs === null || record.timeMs < options.sinceMs)) return false;
  if (options.untilMs !== undefined && (record.timeMs === null || record.timeMs > options.untilMs)) return false;
  if (options.text) {
    const haystack = `${record.name}\n${JSON.stringify(record.attributes)}`.toLowerCase();
    if (!haystack.includes(options.text)) return false;
  }
  return true;
}

/**
 * Format one record as a single text line.
 *
 * @param record - Normalised record.
 * @returns Text line: time, level, service, trace and span ids (short), name or message, duration and attributes.
 */
export function formatRecord(record) {
  const time = record.timeMs === null ? "----------------------" : new Date(record.timeMs).toISOString();
  const ids = record.traceId ? `trace=${record.traceId.slice(0, 8)} span=${record.spanId.slice(0, 8)}` : "trace=-";
  const duration = record.durationMs === null ? "" : ` ${record.durationMs.toFixed(1)}ms`;
  const kind = record.kind === "span" ? "span" : "log ";
  const attributes = Object.keys(record.attributes).length > 0 ? ` ${JSON.stringify(record.attributes)}` : "";
  return `${time} ${record.level.toUpperCase().padEnd(5)} ${kind} ${record.service.padEnd(16)} ${ids} ${record.name}${duration}${attributes}`;
}

/**
 * Read every `*.jsonl` file of the trace directory and collect the matching records.
 *
 * @param options - Parsed options from `parseArgs`.
 * @returns The matching records, oldest first, limited to the newest `options.limit`, and the count of unparsable lines.
 * @throws Error when a file cannot be read.
 */
export async function queryTraces(options) {
  if (!existsSync(options.dir)) {
    return { records: [], skippedLines: 0, dirExists: false };
  }
  const files = readdirSync(options.dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort();
  const records = [];
  let skippedLines = 0;

  for (const file of files) {
    const input = createReadStream(join(options.dir, file), { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
      if (line.trim() === "") continue;
      let flattened;
      try {
        flattened = flattenLine(line, file);
      } catch {
        skippedLines += 1;
        continue;
      }
      for (const record of flattened) {
        if (matches(record, options)) records.push(record);
      }
    }
  }

  records.sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0));
  return { records: records.slice(-options.limit), skippedLines, dirExists: true };
}

/**
 * Render the usage text.
 *
 * @returns Usage text ending with a newline.
 */
export function usage() {
  return [
    "Usage: node scripts/traces.mjs [options]",
    "  --trace <id>        trace id or prefix (8 or more hex characters)",
    "  --service <name>    service.name, for example wowmap-api",
    "  --level <level>     minimum level: debug, info, warn or error",
    "  --text <substring>  case-insensitive match on the name, message or attributes",
    "  --since <time>      ISO 8601 time, or a duration back from now (15m, 2h, 1d)",
    "  --until <time>      ISO 8601 time, or a duration back from now",
    `  --limit <n>         newest n matches (default ${DEFAULT_LIMIT})`,
    "  --json              print a JSON array instead of text lines",
    "  --dir <path>        trace directory (default .me/traces)",
    "",
  ].join("\n");
}

/**
 * Run the query from the command line.
 *
 * @param argv - Arguments after the script name.
 * @returns Process exit code: 0 on success (also when there are no trace files yet).
 * @throws UsageError when the arguments are invalid.
 * @throws Error when a trace file cannot be read.
 */
export async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  const result = await queryTraces(options);
  if (!result.dirExists) {
    process.stderr.write(`traces: no trace directory at ${options.dir}; start the stack with mise run up\n`);
  }
  if (result.skippedLines > 0) {
    process.stderr.write(`traces: skipped ${result.skippedLines} unparsable line(s)\n`);
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
  } else {
    for (const record of result.records) {
      process.stdout.write(`${formatRecord(record)}\n`);
    }
    if (result.records.length === 0) {
      process.stdout.write("No matching records.\n");
    }
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      if (error instanceof UsageError) {
        process.stderr.write(`traces: ${error.message}\n${usage()}`);
        process.exitCode = 2;
        return;
      }
      process.stderr.write(`traces: ${error instanceof Error ? error.message : String(error)}\n`);
      if (error instanceof Error && error.stack) {
        process.stderr.write(`${error.stack}\n`);
      }
      process.exitCode = 1;
    },
  );
}
