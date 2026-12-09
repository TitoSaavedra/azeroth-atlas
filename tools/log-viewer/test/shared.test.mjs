import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatBytes,
  formatDuration,
  levelAtLeast,
  makeMatcher,
  normalizeLevel,
  parseLine,
  ProgressTracker,
} from "../public/shared.mjs";

test("parseLine understands the importer JSON format", () => {
  const record = parseLine('{"ts":"2026-12-06T02:00:13.157+00:00","level":"warning","event":"foliage.x","fdid":7}', 12);
  assert.equal(record.line, 12);
  assert.equal(record.level, "warn");
  assert.equal(record.event, "foliage.x");
  assert.equal(record.fields.fdid, 7);
  assert.ok(record.time > 0);
});

test("parseLine keeps plain stdout lines", () => {
  const record = parseLine("baked species 3 fdid=1 page=0 in 1.0s (3/472)");
  assert.equal(record.json, null);
  assert.equal(record.level, "info");
  assert.equal(record.raw, "baked species 3 fdid=1 page=0 in 1.0s (3/472)");
});

test("parseLine tolerates broken JSON", () => {
  const record = parseLine("{not json");
  assert.equal(record.json, null);
  assert.equal(record.raw, "{not json");
});

test("normalizeLevel maps Python names onto the UI levels", () => {
  assert.equal(normalizeLevel("WARNING"), "warn");
  assert.equal(normalizeLevel("critical"), "error");
  assert.equal(normalizeLevel("INFO"), "info");
  assert.equal(normalizeLevel("debug"), "debug");
});

test("levelAtLeast respects the severity order", () => {
  assert.equal(levelAtLeast("warn", "info"), true);
  assert.equal(levelAtLeast("info", "warn"), false);
  assert.equal(levelAtLeast("error", "debug"), true);
  assert.equal(levelAtLeast("debug", "debug"), true);
});

test("makeMatcher handles literals, regex and invalid regex", () => {
  assert.equal(makeMatcher("tree")({ raw: "A TREE appears" }), true);
  assert.equal(makeMatcher("tree")({ raw: "bush" }), false);
  assert.equal(makeMatcher("/tree|bush/i")({ raw: "Bush" }), true);
  assert.equal(makeMatcher("/(/i")({ raw: "literal /(/i text" }), true);
  assert.equal(makeMatcher("")({ raw: "anything" }), true);
});

test("ProgressTracker aggregates a foliage run", () => {
  const tracker = new ProgressTracker();
  const apply = (payload) => tracker.apply(parseLine(JSON.stringify(payload)));
  apply({
    ts: "2026-12-06T02:00:00.000Z",
    level: "info",
    event: "step.start",
    step: "import.run",
    command: "foliage",
    map_ids: [0, 1],
  });
  apply({
    ts: "2026-12-06T02:00:01.000Z",
    level: "info",
    event: "foliage.census_progress",
    scanned: 200,
    total: 4000,
    found: 50,
  });
  apply({
    ts: "2026-12-06T02:00:02.000Z",
    level: "info",
    event: "foliage.validate_progress",
    done: 10,
    total: 483,
    kept: 9,
  });
  apply({
    ts: "2026-12-06T02:00:03.000Z",
    level: "info",
    event: "foliage.bake_progress",
    done: 32,
    total: 472,
    page: 0,
    pages: 15,
  });
  apply({
    ts: "2026-12-06T02:00:04.000Z",
    level: "info",
    event: "foliage.page_written",
    page: 0,
    pages: 15,
    layers: 2048,
    albedo_bytes: 100,
    surface_bytes: 50,
  });
  apply({ ts: "2026-12-06T02:00:05.000Z", level: "info", event: "foliage.summary", species: 472, instances: 1234 });
  const snapshot = tracker.snapshot(Date.parse("2026-12-06T02:00:05.000Z"));
  assert.equal(snapshot.command, "foliage");
  assert.deepEqual(snapshot.mapIds, [0, 1]);
  assert.equal(snapshot.phase.label, "Horneando impostores");
  assert.equal(snapshot.phase.done, 32);
  assert.equal(snapshot.phase.total, 472);
  assert.ok(snapshot.phase.percent > 6 && snapshot.phase.percent < 7);
  assert.equal(snapshot.pages.written, 1);
  assert.equal(snapshot.pages.total, 15);
  assert.equal(snapshot.pages.bytes, 150);
  assert.equal(snapshot.summary.event, "foliage.summary");
});

test("ProgressTracker falls back to plain baker lines", () => {
  const tracker = new ProgressTracker();
  tracker.apply(parseLine("baked species 9 fdid=1 page=0 in 1.0s (9/472)"));
  tracker.apply(parseLine("page 0: 2048 layers, albedo=44.8 MB, surface=44.8 MB"));
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.phase.done, 9);
  assert.equal(snapshot.phase.total, 472);
  assert.equal(snapshot.pages.written, 1);
});

test("formatting helpers", () => {
  assert.equal(formatDuration(950), "950 ms");
  assert.equal(formatDuration(1500), "1.5 s");
  assert.equal(formatDuration(65_000), "1 min 5 s");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(0), "0 B");
});
test("formatDuration carries seconds into minutes", () => {
  assert.equal(formatDuration(119_600), "2 min 0 s");
});
test("ProgressTracker reports the average rate, not an ETA", () => {
  const tracker = new ProgressTracker();
  const apply = (ts, done) =>
    tracker.apply(
      parseLine(
        JSON.stringify({ ts, level: "info", event: "foliage.bake_progress", done, total: 400, page: 0, pages: 50 }),
      ),
    );
  apply("2026-12-06T00:00:00.000Z", 8);
  apply("2026-12-06T00:01:00.000Z", 16);
  apply("2026-12-06T00:02:00.000Z", 24);
  const snapshot = tracker.snapshot(Date.parse("2026-12-06T00:02:00.000Z"));
  assert.equal(snapshot.phase.etaMs, undefined);
  assert.ok(Math.abs(snapshot.phase.ratePerMinute - 12) < 0.2, String(snapshot.phase.ratePerMinute));
});

test("formatting helpers", () => {
  assert.equal(formatDuration(950), "950 ms");
  assert.equal(formatDuration(1500), "1.5 s");
  assert.equal(formatDuration(65_000), "1 min 5 s");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(0), "0 B");
});
test("formatDuration carries seconds into minutes", () => {
  assert.equal(formatDuration(119_600), "2 min 0 s");
});
