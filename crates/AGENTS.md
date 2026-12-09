# AGENTS.md (crates)

Rust Cargo workspace of the importer: `wowread` (pure parsers), `bakers` (pure transforms and encoders) and `cli`
(binary `wowmap-import`, all I/O). The root `AGENTS.md` rules apply here too.

Specs: `specs/changes/webgpu-architecture/design.md` (sections 2 and 14), `specs/constitution/tech-stack.md`.

## Commands (run from the repository root)
- `mise run rust:check`: rustfmt check and clippy pedantic, warnings as errors.
- `mise run crates:check`: crate graph. `wowread` depends on no workspace crate, `bakers` on `wowread`, `cli` on both.
- `mise run deny`: cargo-deny (licences, advisories, banned crates, sources).
- `mise run test`: cargo tests and the importer tests.
- `mise run build`: `cargo build --workspace`.

## Hard constraints
- `wowread` and `bakers` perform no I/O: no `std::fs`, `std::net`, `std::env`, `std::process`, `std::thread`, no logging crate.
- Every crate has `#![deny(missing_docs)]`; every public item has a doc comment.
- Golden tests use synthetic fixtures only. Tests never read the WoW install; game data is never committed.
- The WoW install is read-only. Never write to `G:\BattleNet\World of Warcraft\_forever_`.
- Outputs are written to a `.part` file and renamed on success.
- Parallel stages use rayon.
- Logs use `tracing` JSON lines with the same field and event names as the Python importer.
- A new crate needs a rule in `scripts/check-crate-graph.mjs` before it lands.
