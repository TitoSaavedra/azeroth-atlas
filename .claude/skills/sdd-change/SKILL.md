---
name: sdd-change
description: Create, validate and merge a spec-driven change in specs/changes/. Use when a roadmap item starts (propose), when its spec delta must be checked, or when the owner has validated it and the delta must be merged into specs/capabilities/ and the folder deleted.
disable-model-invocation: true
---

# SDD change

Follow `AGENTS.md` (Workflow and Writing style). `specs/` is the source of truth.

## 1. Propose
1. Branch from `main` (one roadmap item per branch and change).
2. Read `specs/constitution/` and the capability specs the change touches under `specs/capabilities/<capability>/spec.md`.
3. Create `specs/changes/<name>/` with `proposal.md`, `spec-delta.md`, `tasks.md` and `validation.md`. Add `design.md` when the change alters architecture.
4. Write the delta with one block per capability:
   - heading `# Capability: {capability}`; add ` (new)` only when the capability does not exist yet;
   - one or more of `## ADDED`, `## MODIFIED`, `## REMOVED`;
   - each requirement is `### Requirement: {name}` followed by its text.
   - In the living spec, each requirement is a `## {name}` section. MODIFIED and REMOVED must name one of those
     sections; ADDED must not. A `(new)` capability has only an ADDED section (no MODIFIED, no REMOVED).
5. Leave no `TODO`, `TBD`, `FILL` or `<...>` template markers. Record open product or architecture questions in the change, do not invent answers.
6. Run `mise run check-specs`. Fix every reported rule before you continue.

## 2. Implement
- Work in small task groups from `tasks.md`. Each task ships its tests and its docs in the same change.
- When a signature changes, update its TSDoc and every caller in the same change.
- Run `mise run check:fast` after each group.

## 3. Validate
- The owner checks the work against `validation.md`. Do not mark it passed yourself.

## 4. Merge (after the owner validates)
1. For each block: `ADDED` requirements are appended to `specs/capabilities/<capability>/spec.md` as `## {name}` sections; `MODIFIED` replaces the named `## {name}` section; `REMOVED` deletes it. A `(new)` capability gets a `# Capability: {name}` heading and a `## Purpose` section first.
2. Remove the roadmap item from `specs/constitution/roadmap.md`.
3. Delete `specs/changes/<name>/`. There is no archive folder; git history is the record.
4. Run `mise run check-specs` and `mise run check`.
