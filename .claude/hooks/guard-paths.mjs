#!/usr/bin/env node
/**
 * PreToolUse guard for Claude Code (wired in `.claude/settings.json`).
 *
 * Blocks any tool call whose input touches a forbidden path:
 *
 * - `.me/sessions/` (exported session transcripts, never agent context), and
 * - the WoW install `G:\BattleNet\World of Warcraft\_forever_` (a read-only data source).
 *
 * The hook reads the tool-call JSON on stdin. When a path matches, it writes the reason to stderr and exits with
 * code 2, which makes Claude Code reject the call and show the reason to the agent. Otherwise it exits with 0.
 * A malformed hook input fails open (exit 0) and is logged, so a broken hook never blocks the whole session.
 *
 * Logs are JSON lines on stderr. They never contain file contents, only the tool name and the rule that matched.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Tool input fields that carry a path or a path-like pattern, per tool. Text bodies (`content`, `old_string`,
 * `new_string`) are not scanned, so writing documentation that mentions a forbidden path is allowed.
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const PATH_FIELDS = {
  Read: ["file_path"],
  Edit: ["file_path"],
  Write: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Glob: ["path", "pattern"],
  Grep: ["path", "glob"],
  Bash: ["command"],
};

/**
 * Forbidden path rules. Each pattern runs on a normalised string (lower case, forward slashes, no repeated
 * slashes), so `X:\Github\...\.me\sessions\a.jsonl`, `.me/sessions/a` and `cat .me/sessions/a` all match.
 *
 * @type {ReadonlyArray<{ readonly name: string, readonly pattern: RegExp, readonly reason: string }>}
 */
const FORBIDDEN = [
  {
    name: "session-transcripts",
    pattern: /(?:^|[^a-z0-9_.-])\.me\/sessions(?:\/|$|[\s'"`])/,
    reason: ".me/sessions/ holds exported session transcripts. Agents never read, search or edit them (AGENTS.md).",
  },
  {
    name: "wow-install-windows",
    pattern: /(?:^|[^a-z0-9])g:\/battlenet\/world of warcraft\/_forever_(?:\/|$|[\s'"`])/,
    reason: "The WoW install (G:\\BattleNet\\World of Warcraft\\_forever_) is read-only and off limits to tools.",
  },
  {
    name: "wow-install-git-bash",
    pattern: /(?:^|[^a-z0-9])\/g\/battlenet\/world of warcraft\/_forever_(?:\/|$|[\s'"`])/,
    reason: "The WoW install (G:\\BattleNet\\World of Warcraft\\_forever_) is read-only and off limits to tools.",
  },
];

/**
 * Writes one structured log record as a JSON line on stderr.
 *
 * @param {"debug" | "info" | "warn" | "error"} level Severity of the record.
 * @param {string} event Stable English event name, for example `guard.blocked`.
 * @param {Record<string, unknown>} fields Extra fields. Never contains file contents or secrets.
 * @returns {void}
 */
function log(level, event, fields = {}) {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, component: "guard-paths", ...fields })}\n`);
}

/**
 * Reads all of standard input as text.
 *
 * @returns {string} The raw hook input, or an empty string when stdin is empty.
 * @throws {Error} When stdin cannot be read.
 */
function readStdin() {
  return readFileSync(0, "utf8");
}

/**
 * Normalises a string for matching: lower case, forward slashes, no repeated slashes.
 *
 * @param {string} value The raw value taken from the tool input.
 * @returns {string} The normalised value.
 */
function normalise(value) {
  return value.toLowerCase().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

/**
 * Collects the path-like string values of one tool call.
 *
 * @param {string} toolName Name of the tool, for example `Edit` or `Bash`.
 * @param {Record<string, unknown>} toolInput The `tool_input` object of the hook input.
 * @returns {string[]} The values to check. Empty when the tool has no path fields.
 */
function pathValues(toolName, toolInput) {
  const fields = PATH_FIELDS[toolName] ?? [];
  /** @type {string[]} */
  const values = [];
  for (const field of fields) {
    const value = toolInput[field];
    if (typeof value === "string" && value.length > 0) {
      values.push(value);
    }
  }
  return values;
}

/**
 * Finds the first forbidden rule that one of the values matches.
 *
 * @param {string[]} values Raw path-like values from the tool input.
 * @returns {{ readonly name: string, readonly reason: string, readonly value: string } | undefined} The matching
 * rule and the value that matched, or undefined when every value is allowed.
 */
function findViolation(values) {
  for (const value of values) {
    const normalised = normalise(value);
    for (const rule of FORBIDDEN) {
      if (rule.pattern.test(normalised)) {
        return { name: rule.name, reason: rule.reason, value };
      }
    }
  }
  return undefined;
}

/**
 * Runs the guard for one hook input and returns the process exit code.
 *
 * @param {string} rawInput The raw JSON of the hook input from stdin.
 * @returns {0 | 2} 2 when the tool call must be blocked, 0 otherwise.
 */
function guard(rawInput) {
  /** @type {{ tool_name?: unknown, tool_input?: unknown }} */
  let hookInput;
  try {
    hookInput = rawInput.trim() === "" ? {} : JSON.parse(rawInput);
  } catch (error) {
    log("error", "guard.invalid_input", { message: error instanceof Error ? error.message : String(error) });
    return 0;
  }

  const toolName = typeof hookInput.tool_name === "string" ? hookInput.tool_name : "unknown";
  const toolInput =
    typeof hookInput.tool_input === "object" && hookInput.tool_input !== null
      ? /** @type {Record<string, unknown>} */ (hookInput.tool_input)
      : {};

  const violation = findViolation(pathValues(toolName, toolInput));
  if (violation === undefined) {
    log("debug", "guard.allowed", { tool: toolName });
    return 0;
  }

  log("warn", "guard.blocked", { tool: toolName, rule: violation.name });
  process.stderr.write(
    `Blocked ${toolName}: ${violation.reason} Use another path. Project root: ${resolve(process.env.CLAUDE_PROJECT_DIR ?? ".")}\n`,
  );
  return 2;
}

/**
 * Hook entry point: reads stdin, runs the guard and sets the exit code.
 *
 * @returns {void}
 */
function main() {
  let rawInput = "";
  try {
    rawInput = readStdin();
  } catch (error) {
    log("error", "guard.stdin_failed", { message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 0;
    return;
  }
  process.exitCode = guard(rawInput);
}

main();
