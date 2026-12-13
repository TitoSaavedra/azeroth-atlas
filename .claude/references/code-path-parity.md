# Code Path Parity: full matrix

Passive reference, reached from root `AGENTS.md` "Code Path Parity". It holds the full cross-subproject parity rows; root keeps one summary bullet per group naming its files. Read the full row here before touching any file named in root's Code Path Parity section.

Each row states:

- **Files**: every copy or twin, by repo-relative path. No "and similar": a file not listed is not checked.
- **What duplicates**: the logic that is shared and the shape the duplication has (byte-identical copy, matching halves of a contract, same literal across layers).
- **Check**: for byte-identical copies, the command that recomputes the hash of every copy and the expected value; a hash nobody can recompute is not a baseline. For copies that have already diverged, say so and name how to establish the good version before propagating anything.
- **What breaks silently**: the failure a missed update produces, so the reader knows what to look for.

Format and examples: `.claude/references/code-path-parity-format.md`.

---

<!-- Add parity rows below this line. The skill never edits below. -->

| Group | Files | What duplicates | Check | What breaks silently |
|---|---|---|---|---|
| Area table | `crates/navmesh/src/area.rs` (navmesh side; the router and engine sides join in their tracks) | Surface area ids 1 to 8, polygon flags `1 \| (1 << id)`, names and producer strings, hashed into the settings hash | `NavSettings::product(4).settings_hash()` before and after the change; `cargo test -p navmesh` | A changed id, flag or producer changes the settings hash, so every baked `.wnav` is judged stale, or a query reads the wrong area |
| Curated JSON Schema and `routedata::curated` | `docs/schemas/transports.v1.schema.json`, `crates/routedata/src/curated.rs`, `crates/routedata/tests/fixtures/transports.example.json` | The field table: required fields, enums, numeric bounds, string lengths, patterns and array sizes, in the schema and in `FIELD_RULES` | `cargo test -p routedata curated_schema_parity` | An editor validating with the schema accepts a file the stage rejects, or the reverse |
