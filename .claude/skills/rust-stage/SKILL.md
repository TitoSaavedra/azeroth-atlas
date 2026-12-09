---
name: rust-stage
description: Scaffold an importer stage in the Rust workspace (pure transform in crates/bakers or parser in crates/wowread, I/O and progress in crates/cli), with a golden test on a synthetic fixture. Use when a Python importer stage is ported to Rust or a new importer stage is added.
disable-model-invocation: true
---

# Rust importer stage

Read first: `crates/AGENTS.md`, `specs/changes/webgpu-architecture/design.md` section 14, and the importer rows of
`specs/constitution/tech-stack.md`. Use Context7 for any crate API you use.

## Placement
- Parsing of game formats: `crates/wowread` (pure). No `std::fs`, `std::net`, `std::env`, `std::process`, `std::thread`.
- Transforms and encoders: `crates/bakers` (pure). Same restrictions; it depends on `wowread` only.
- Reading the install, writing `.part` files, threads, rayon, progress and logs: `crates/cli`.

## Steps
1. Add the module (`crates/bakers/src/<stage>.rs` or similar). Every public item has a doc comment; the crate has
   `#![deny(missing_docs)]`.
2. Add a golden test on a **synthetic** fixture committed under the crate's `tests/fixtures/`. Never commit game data.
   The test compares bytes or a checksum with the expected output.
3. In `crates/cli`, wire the stage to rayon (`par_iter` per tile or ADT), write through a `.part` file and rename it
   on success, and emit progress at most once per second from the coordinator.
4. Logs: `tracing` spans per stage and per run, JSON output. Use the same field and event names as the Python
   importer so `tools/log-viewer` reads both (`mise run logs:search`).
5. Keep the Python stage until real-data parity passes (run locally, summary only in `validation.md`, section D).
   Then remove the Python stage in its own change.

## Verify
- `mise run rust:check` (rustfmt and clippy pedantic, warnings as errors).
- `mise run crates:check` (crate graph) and `mise run deny`.
- `mise run test` (cargo tests and the importer tests).
