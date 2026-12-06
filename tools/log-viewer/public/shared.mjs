/**
 * Pure helpers shared by the log viewer UI and its command line.
 *
 * Nothing here touches the DOM or the filesystem, so the same parsing, filtering and progress aggregation run in the
 * browser and in `cli.mjs` (`node --test` covers them in `test/shared.test.mjs`).
 */

/** Ordered severities used by the level filter. */
export const LEVELS = ["debug", "info", "warn", "error"];

/**
 * Map Python logging level names onto the four levels the UI filters.
 *
 * @param {string} level - Raw level from a record.
 * @returns {string} `debug`, `info`, `warn` or `error`.
 */
export function normalizeLevel(level) {
  switch (level.toLowerCase()) {
    case "warning":
      return "warn";
    case "critical":
    case "fatal":
      return "error";
    case "debug":
      return "debug";
    case "error":
      return "error";
    default:
      return "info";
  }
}

/**
 * Parse one log line into a record the UI can render.
 *
 * JSON lines (the importer's telemetry) become structured records; anything else is kept as plain text so build
 * output such as `baked species 12 ... (12/472)` still shows up.
 *
 * @param {string} raw - Line without its trailing newline (a trailing `\r` is tolerated).
 * @param {number} [lineNumber] - 1-based line number in the file.
 * @returns {{line: number, raw: string, json: object|null, time: number|null, level: string, event: string, message: string, fields: object}}
 *   The normalized record.
 */
export function parseLine(raw, lineNumber = 0) {
  const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  const base = {
    line: lineNumber,
    raw: text,
    json: null,
    time: null,
    level: "info",
    event: "",
    message: text,
    fields: {},
  };
  if (!text.startsWith("{")) {
    return base;
  }
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return base;
    }
    const { ts, level, event, ...fields } = parsed;
    const time = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    return {
      ...base,
      json: parsed,
      time: Number.isFinite(time) ? time : null,
      level: typeof level === "string" ? normalizeLevel(level) : "info",
      event: typeof event === "string" ? event : "",
      message: typeof event === "string" ? event : text,
      fields,
    };
  } catch {
    return base;
  }
}

/**
 * Tell whether a level passes the minimum severity.
 *
 * @param {string} level - Record level.
 * @param {string} minimum - Minimum level (`debug`, `info`, `warn` or `error`).
 * @returns {boolean} True when the record should be shown.
 */
export function levelAtLeast(level, minimum) {
  const index = LEVELS.indexOf(level);
  const min = LEVELS.indexOf(minimum);
  if (min < 0) {
    return true;
  }
  return (index < 0 ? LEVELS.indexOf("info") : index) >= min;
}

/**
 * Build a filter predicate for the search box.
 *
 * A plain query is a case-insensitive substring test. A query wrapped in slashes (`/tree|bush/i`) is a regular
 * expression. Invalid expressions fall back to the literal query instead of throwing.
 *
 * @param {string} query - Raw text typed by the user.
 * @returns {(record: ReturnType<typeof parseLine>) => boolean} Predicate over records.
 */
export function makeMatcher(query) {
  const trimmed = query.trim();
  if (trimmed === "") {
    return () => true;
  }
  if (trimmed.length > 2 && trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    const end = trimmed.lastIndexOf("/");
    const body = trimmed.slice(1, end);
    const flags = trimmed.slice(end + 1) || "i";
    try {
      const regex = new RegExp(body, flags);
      return (record) => regex.test(record.raw);
    } catch {
      // Fall through to the literal match.
    }
  }
  const needle = trimmed.toLowerCase();
  return (record) => record.raw.toLowerCase().includes(needle);
}

/**
 * Accumulate import progress from telemetry records.
 *
 * The tracker understands the importer's `step.start`/`step.end`, the foliage census/validation/bake/page events
 * and every `*.summary` event. Unknown events are ignored, so new steps keep working.
 */
export class ProgressTracker {
  constructor() {
    this.runStartedMs = null;
    this.runFinishedMs = null;
    this.steps = new Map();
    this.phase = null;
    this.pages = { written: 0, total: null, bytes: 0 };
    this.summary = null;
    this.counts = { lines: 0, warnings: 0, errors: 0 };
    this.command = null;
    this.mapIds = null;
  }

  /**
   * Feed one parsed record.
   *
   * @param {ReturnType<typeof parseLine>} record - Record from {@link parseLine}.
   * @returns {void}
   */
  apply(record) {
    this.counts.lines += 1;
    if (record.level === "warning" || record.level === "warn") {
      this.counts.warnings += 1;
    } else if (record.level === "error" || record.level === "critical") {
      this.counts.errors += 1;
    }
    const fields = record.fields ?? {};

    if (record.event === "step.start") {
      if (record.time !== null && this.runStartedMs === null) {
        this.runStartedMs = record.time;
      }
      const step = String(fields.step ?? "");
      this.steps.set(step, { name: step, status: "running", startedMs: record.time, durationMs: null });
      if (step === "import.run") {
        this.command = typeof fields.command === "string" ? fields.command : null;
        this.mapIds = Array.isArray(fields.map_ids) ? fields.map_ids : null;
      }
      return;
    }

    if (record.event === "step.end" || record.event === "step.error") {
      const step = String(fields.step ?? "");
      const existing = this.steps.get(step) ?? { name: step, startedMs: record.time, durationMs: null };
      this.steps.set(step, {
        ...existing,
        status: record.event === "step.end" ? "done" : "error",
        durationMs: typeof fields.duration_ms === "number" ? fields.duration_ms : null,
        error: record.event === "step.error" ? String(fields.error_message ?? "") : undefined,
      });
      if (step === "import.run") {
        this.runFinishedMs = record.time;
      }
      return;
    }

    if (record.event === "foliage.census_progress") {
      this.setPhase("Censo de especies", "census", fields, record.time);
      return;
    }
    if (record.event === "foliage.validate_progress") {
      this.setPhase("Validando mallas", "validate", fields, record.time);
      return;
    }
    if (record.event === "foliage.bake_progress") {
      this.setPhase("Horneando impostores", "bake", fields, record.time);
      if (typeof fields.pages === "number") {
        this.pages.total = fields.pages;
      }
      return;
    }
    if (record.event === "foliage.page_written") {
      this.pages.written += 1;
      if (typeof fields.layers === "number") {
        this.pages.layers = fields.layers;
      }
      if (typeof fields.albedo_bytes === "number") {
        this.pages.bytes += fields.albedo_bytes;
      }
      if (typeof fields.surface_bytes === "number") {
        this.pages.bytes += fields.surface_bytes;
      }
      if (typeof fields.pages === "number") {
        this.pages.total = fields.pages;
      }
      return;
    }
    if (record.event.endsWith(".summary")) {
      this.summary = { event: record.event, fields, time: record.time };
      return;
    }

    this.applyTextProgress(record);
  }

  /**
   * Fallback for plain stdout lines (the baker prints its progress outside telemetry too).
   *
   * @param {ReturnType<typeof parseLine>} record - Record from {@link parseLine}.
   * @returns {void}
   */
  applyTextProgress(record) {
    if (record.event !== "") {
      return;
    }
    const bake = /baked species \d+.*?\((\d+)\/(\d+)\)/.exec(record.raw);
    if (bake !== null) {
      this.setPhase("Horneando impostores", "bake", {
        done: Number(bake[1]),
        total: Number(bake[2]),
        pages: this.pages.total,
      }, record.time);
      return;
    }
    const page = /^page (\d+): (\d+) layers, albedo=([\d.]+) MB, surface=([\d.]+) MB/.exec(record.raw);
    if (page !== null) {
      this.pages.written += 1;
      this.pages.layers = Number(page[2]);
      this.pages.bytes += (Number(page[3]) + Number(page[4])) * 1024 * 1024;
    }
  }

  /**
   * Start or update the current phase.
   *
   * @param {string} label - Human label of the phase.
   * @param {string} key - Stable phase key.
   * @param {object} fields - Event fields with `done`/`total`/`kept`/`scanned`.
   * @param {number|null} time - Event timestamp.
   * @returns {void}
   */
  setPhase(label, key, fields, time) {
    const done = Number(fields.done ?? fields.scanned ?? 0);
    const total = Number(fields.total ?? 0);
    if (this.phase === null || this.phase.key !== key) {
      this.phase = {
        key,
        label,
        done,
        total,
        startedMs: time,
        kept: fields.kept ?? null,
        samples: time === null ? [] : [{ t: time, d: done }],
      };
      return;
    }
    if (time !== null && done !== this.phase.done) {
      this.phase.samples.push({ t: time, d: done });
      if (this.phase.samples.length > 8) {
        this.phase.samples.shift();
      }
    }
    this.phase.done = Number.isFinite(done) ? done : this.phase.done;
    this.phase.total = Number.isFinite(total) && total > 0 ? total : this.phase.total;
    if (fields.kept !== undefined) {
      this.phase.kept = fields.kept;
    }
  }

  /**
   * Snapshot for rendering.
   *
   * @param {number} [nowMs] - Clock used to compute elapsed/ETA (defaults to `Date.now()`).
   * @returns {object} A serializable snapshot.
   */
  snapshot(nowMs = Date.now()) {
    const now = this.runFinishedMs ?? nowMs;
    const elapsedMs = this.runStartedMs === null ? 0 : Math.max(0, now - this.runStartedMs);
    let percent = null;
    let etaMs = null;
    if (this.phase !== null && this.phase.total > 0) {
      percent = Math.min(100, (this.phase.done / this.phase.total) * 100);
      const samples = this.phase.samples ?? [];
      const perUnit = [];
      for (let index = 1; index < samples.length; index += 1) {
        const dt = samples[index].t - samples[index - 1].t;
        const dd = samples[index].d - samples[index - 1].d;
        if (dt > 0 && dd > 0) {
          perUnit.push(dt / dd);
        }
      }
      if (perUnit.length > 0 && percent < 100) {
        perUnit.sort((left, right) => left - right);
        const median = perUnit[Math.floor(perUnit.length / 2)];
        etaMs = Math.max(0, (this.phase.total - this.phase.done) * median);
      }
    }
    return {
      command: this.command,
      mapIds: this.mapIds,
      runStartedMs: this.runStartedMs,
      runFinishedMs: this.runFinishedMs,
      elapsedMs,
      phase: this.phase === null ? null : { ...this.phase, percent, etaMs },
      pages: { ...this.pages },
      steps: [...this.steps.values()],
      summary: this.summary,
      counts: this.counts,
    };
  }
}

/**
 * Render a duration for the UI.
 *
 * @param {number|null|undefined} ms - Duration in milliseconds.
 * @returns {string} `—`, `1.2 s`, or `3 min 4 s`.
 */
export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)} s`;
  }
  const roundedSeconds = Math.round(seconds);
  const minutes = Math.floor(roundedSeconds / 60);
  const rest = roundedSeconds % 60;
  if (minutes < 60) {
    return `${minutes} min ${rest} s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

/**
 * Render a byte count for the UI.
 *
 * @param {number} bytes - Byte count.
 * @returns {string} `12.3 MB`-style string.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}
