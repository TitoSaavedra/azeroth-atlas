#!/usr/bin/env node
// Verifies the SDD specs in this repository. Exit 0 when no errors are found, 1 otherwise.
// Run through `mise run check-specs`. No dependencies beyond Node built-ins.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const errors = [];
const fail = (message) => errors.push(message);
const rel = (path) => relative(ROOT, path).split("\\").join("/");
const read = (path) => readFileSync(path, "utf8");
const dirs = (path) =>
  readdirSync(path)
    .map((name) => join(path, name))
    .filter((p) => statSync(p).isDirectory());
const files = (path) =>
  readdirSync(path)
    .map((name) => join(path, name))
    .filter((p) => statSync(p).isFile());

/**
 * Collects every Markdown file under `dir`.
 *
 * @param dir - Directory path to walk recursively.
 * @returns List of absolute paths to `.md` files.
 */
function specFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...specFiles(path));
    else if (entry.endsWith(".md")) out.push(path);
  }
  return out;
}

// 1. Constitution spine.
for (const name of ["mission.md", "tech-stack.md", "roadmap.md"]) {
  const path = join(ROOT, "specs/constitution", name);
  if (!existsSync(path)) fail(`missing specs/constitution/${name}`);
}
const roadmapPath = join(ROOT, "specs/constitution/roadmap.md");
if (existsSync(roadmapPath) && !/^##\s+Phase\s+/m.test(read(roadmapPath))) {
  fail('specs/constitution/roadmap.md has no "## Phase" heading');
}

// 2. Agent bridge.
if (!existsSync(join(ROOT, "AGENTS.md"))) fail("missing AGENTS.md");
const claudePath = join(ROOT, "CLAUDE.md");
if (!existsSync(claudePath)) fail("missing CLAUDE.md");
else if (
  !read(claudePath)
    .split(/\r?\n/)
    .some((line) => line.trim() === "@AGENTS.md")
) {
  fail("CLAUDE.md does not import @AGENTS.md");
}

// 3. Clean-style rules: no history folders, no placeholders, no archive references.
for (const forbidden of ["specs/changes/archive", "specs/capabilities/archive"]) {
  if (existsSync(join(ROOT, forbidden))) fail(`${forbidden}/ must not exist (history lives in git)`);
}
const changesDir = join(ROOT, "specs/changes");
if (existsSync(changesDir)) {
  for (const dir of dirs(changesDir)) {
    const name = dir.split(/[\\/]/).pop();
    if (/^\d{4}-\d{2}-\d{2}/.test(name)) fail(`specs/changes/${name} is a dated folder; changes are not dated`);
  }
}
for (const file of specFiles(join(ROOT, "specs"))) {
  const text = read(file);
  const where = rel(file);
  if (/<(TODO|TBD|FILL|\.\.\.)[^>\n]*>/i.test(text)) fail(`${where} contains an unfilled template marker`);
  if (/archive\//.test(text) || /\barchived\b/i.test(text)) {
    fail(`${where} refers to archived history (the only recovery pointer is AGENTS.md)`);
  }
}

// 4. Capabilities: one living spec per folder, with the required sections.
const capabilitiesDir = join(ROOT, "specs/capabilities");
if (!existsSync(capabilitiesDir)) fail("missing specs/capabilities/");
else {
  for (const dir of dirs(capabilitiesDir)) {
    const spec = join(dir, "spec.md");
    const name = rel(dir);
    if (!existsSync(spec)) {
      fail(`${name} has no spec.md`);
      continue;
    }
    const text = read(spec);
    if (!/^# Capability: /m.test(text)) fail(`${rel(spec)} has no "# Capability:" heading`);
    if (!/^## Purpose/m.test(text)) fail(`${rel(spec)} has no "## Purpose" section`);
  }
  for (const file of files(capabilitiesDir)) {
    if (file.endsWith(".md")) fail(`${rel(file)} must live in its own capability folder`);
  }
}

// 5. Changes in flight: the four required files.
if (existsSync(changesDir)) {
  for (const dir of dirs(changesDir)) {
    for (const required of ["proposal.md", "spec-delta.md", "tasks.md", "validation.md"]) {
      if (!existsSync(join(dir, required))) fail(`change "${rel(dir)}" is missing ${required}`);
    }
  }
}

// 6. Change deltas: one block per capability, with ADDED, MODIFIED or REMOVED requirements.
const DELTA_SECTIONS = ["ADDED", "MODIFIED", "REMOVED"];

/**
 * Lists the requirement names of a living capability spec, read from its `## ` section headings.
 * @param {string} path Absolute path to `specs/capabilities/{name}/spec.md`.
 * @returns {Set<string>} The section names that a MODIFIED or REMOVED requirement may target.
 */
function livingSections(path) {
  const names = new Set();
  for (const line of read(path).split(/\r?\n/)) {
    const match = /^## (.+?)\s*$/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

/**
 * Parses one `spec-delta.md` and records every format error and every reference to a missing capability or section.
 * @param {string} path Absolute path to the change's `spec-delta.md`.
 */
function checkDelta(path) {
  const where = rel(path);
  const blocks = [];
  let block = null;
  let section = null;
  let requirement = null;
  let inFence = false;
  const seenCapabilities = new Set();
  read(path)
    .split(/\r?\n/)
    .forEach((line, index) => {
      const at = `${where}:${index + 1}`;
      if (/^```/.test(line)) {
        inFence = !inFence;
        if (requirement) requirement.body += 1;
        return;
      }
      if (inFence) {
        if (requirement) requirement.body += 1;
        return;
      }
      const capability = /^# Capability: ([a-z][a-z0-9-]*)( \(new\))?\s*$/.exec(line);
      if (capability) {
        block = { name: capability[1], isNew: Boolean(capability[2]), at, sections: new Map() };
        if (seenCapabilities.has(block.name)) fail(`${at} capability "${block.name}" appears in more than one block`);
        seenCapabilities.add(block.name);
        blocks.push(block);
        section = null;
        requirement = null;
        return;
      }
      if (/^# /.test(line)) {
        if (!/^# Spec delta: /.test(line))
          fail(`${at} unexpected top-level heading (expected "# Spec delta:" or "# Capability:")`);
        return;
      }
      const sectionHeading = /^## (.+?)\s*$/.exec(line);
      if (sectionHeading) {
        section = null;
        requirement = null;
        if (!block) {
          fail(`${at} "## ${sectionHeading[1]}" appears before the first capability block`);
          return;
        }
        if (!DELTA_SECTIONS.includes(sectionHeading[1])) {
          fail(`${at} unknown section "## ${sectionHeading[1]}" (use ADDED, MODIFIED or REMOVED)`);
          return;
        }
        if (block.sections.has(sectionHeading[1])) fail(`${at} duplicate "## ${sectionHeading[1]}" in ${block.name}`);
        block.sections.set(sectionHeading[1], new Map());
        section = sectionHeading[1];
        return;
      }
      const subHeading = /^### (.+?)\s*$/.exec(line);
      if (subHeading) {
        requirement = null;
        const named = /^Requirement: (.+)$/.exec(subHeading[1]);
        if (!section) {
          fail(`${at} requirement outside an ADDED, MODIFIED or REMOVED section`);
          return;
        }
        if (!named) {
          fail(`${at} heading must read "### Requirement: <name>"`);
          return;
        }
        const requirements = block.sections.get(section);
        if (requirements.has(named[1])) fail(`${at} duplicate requirement "${named[1]}" in ${block.name} ${section}`);
        requirement = { name: named[1], at, body: 0 };
        requirements.set(named[1], requirement);
        return;
      }
      if (/^#{4,6} /.test(line)) return;
      if (line.trim() === "") return;
      if (!block) return;
      if (!section) {
        fail(`${at} text under "# Capability: ${block.name}" must sit inside an ADDED, MODIFIED or REMOVED section`);
        return;
      }
      if (!requirement) {
        fail(`${at} text under "## ${section}" must sit inside a requirement`);
        return;
      }
      requirement.body += 1;
    });

  if (blocks.length === 0) fail(`${where} has no "# Capability:" block`);
  for (const current of blocks) {
    const livingPath = join(capabilitiesDir, current.name, "spec.md");
    const exists = existsSync(livingPath);
    if (current.sections.size === 0)
      fail(`${current.at} capability "${current.name}" has no ADDED, MODIFIED or REMOVED section`);
    if (current.isNew) {
      if (exists) fail(`${current.at} "${current.name} (new)" already exists in specs/capabilities/`);
      for (const forbidden of ["MODIFIED", "REMOVED"]) {
        if (current.sections.has(forbidden))
          fail(`${current.at} new capability "${current.name}" cannot have a ${forbidden} section`);
      }
    } else if (!exists) {
      fail(
        `${current.at} capability "${current.name}" does not exist in specs/capabilities/ (mark it "(new)" if it is new)`,
      );
    }
    const living = exists ? livingSections(livingPath) : new Set();
    for (const [name, requirements] of current.sections) {
      if (requirements.size === 0) fail(`${current.at} "## ${name}" in ${current.name} has no requirement`);
      for (const req of requirements.values()) {
        if (req.body === 0) fail(`${req.at} requirement "${req.name}" has no text`);
        if (name === "ADDED" && living.has(req.name)) {
          fail(`${req.at} ADDED "${req.name}" already exists in ${current.name}; use MODIFIED`);
        }
        if ((name === "MODIFIED" || name === "REMOVED") && !living.has(req.name)) {
          fail(`${req.at} ${name} "${req.name}" is not a "## " section of ${current.name}`);
        }
      }
    }
  }
}

if (existsSync(changesDir)) {
  for (const dir of dirs(changesDir)) {
    const deltaPath = join(dir, "spec-delta.md");
    if (existsSync(deltaPath)) checkDelta(deltaPath);
  }
}

if (errors.length > 0) {
  for (const message of errors) console.error(`[FAIL] ${message}`);
  console.error(`\n${errors.length} error(s).`);
  process.exit(1);
}
console.log("Specs OK.");
