#!/usr/bin/env node
/**
 * Stop hook for Claude Code (wired in `.claude/settings.json`).
 *
 * When the agent finishes a turn, runs `mise run check:fast` (types and lint). If it fails, the hook exits with
 * code 2 and passes the tail of the output back to the agent, which then keeps working on the failure.
 *
 * Loop guard: Claude Code sets `stop_hook_active` in the hook input when the agent is already continuing because
 * of a Stop hook. The hook then exits with 0 without checking, so a failure the agent cannot fix does not keep the
 * session running forever. TODO(spike S10): confirm the field name and its behaviour in `validation.md`, section SP,
 * before relying on it. The hook keeps no state of its own.
 *
 * Logs are JSON lines on stderr. The check output is returned to the agent, never written to a file.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Maximum time for `mise run check:fast`, in milliseconds.
 */
const CHECK_TIMEOUT_MS = 240_000;

/**
 * Number of trailing output lines returned to the agent when the check fails.
 */
const TAIL_LINES = 80;

/**
 * Writes one structured log record as a JSON line on stderr.
 *
 * @param {"debug" | "info" | "warn" | "error"} level Severity of the record.
 * @param {string} event Stable English event name, for example `stop_check.failed`.
 * @param {Record<string, unknown>} fields Extra fields. Never contains secrets.
 * @returns {void}
 */
function log(level, event, fields = {}) {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, component: "stop-check", ...fields })}\n`);
}

/**
 * Reads the hook input from stdin.
 *
 * @returns {{ stop_hook_active?: unknown }} The parsed input, or an empty object when stdin is empty or invalid.
 */
function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() === "" ? {} : JSON.parse(raw);
  } catch (error) {
    log("error", "stop_check.invalid_input", { message: error instanceof Error ? error.message : String(error) });
    return {};
  }
}

/**
 * Keeps the last lines of a text, so the agent gets the most relevant part of a long log.
 *
 * @param {string} text The full output.
 * @param {number} lines How many trailing lines to keep.
 * @returns {string} The trailing lines joined with newlines.
 */
function tail(text, lines) {
  return text.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

/**
 * Hook entry point: runs the fast checks unless the loop guard is set, and sets the exit code.
 *
 * @returns {void}
 */
function main() {
  const input = readHookInput();
  if (input.stop_hook_active === true) {
    log("info", "stop_check.skipped", { reason: "stop_hook_active" });
    process.exitCode = 0;
    return;
  }

  const projectDir = resolve(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const started = Date.now();
  const result = spawnSync("mise", ["run", "check:fast"], {
    cwd: projectDir,
    encoding: "utf8",
    timeout: CHECK_TIMEOUT_MS,
    windowsHide: true,
  });

  if (result.error !== undefined) {
    log("error", "stop_check.unavailable", { message: result.error.message });
    process.exitCode = 0;
    return;
  }

  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status === 0) {
    log("info", "stop_check.passed", { durationMs: Date.now() - started });
    process.exitCode = 0;
    return;
  }

  log("warn", "stop_check.failed", { status: result.status, durationMs: Date.now() - started });
  process.stderr.write(`mise run check:fast failed. Fix these errors before you finish:\n${tail(output, TAIL_LINES)}\n`);
  process.exitCode = 2;
}

main();
