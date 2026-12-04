# Handoff: wow-map (2026-11-29)

Read `AGENTS.md` and `specs/` first. Talk to the owner in Spanish; everything in the repo is in English.
**Never read `.me/sessions/`.**

## What it is
A local, standalone "Google Maps of WoW Forever": Docker with db (PostGIS, port 5433), api (Hono, 3102) and web
(Caddy + Svelte + MapLibre GL, **http://127.0.0.1:3100**). The importer reads the client read-only through our own
`wowread`. Commands: `mise run up | import | test | check | check-specs`.

## Where we are
- `main`: the archived walking-skeleton change (the Eastern Kingdoms terrain, unit tests).
- **Branch `feat/world-layout`** (not merged, not pushed): the change `specs/changes/world-layout/`.
  - Done: Kalimdor and the Eastern Kingdoms on one 128 × 128 ADT world grid, `/tiles/world/{z}/{x}/{y}.webp`
    (z0 to z7), continent picker with `flyTo`, MH2O liquid parsing, transparent water in the tiles, and an animated
    water shader layer (`web/src/map/water-layer.ts`). The import ran: 736 + 988 tiles, 0 errors.
  - **Fixed (1ab7d07):** the "only water" bug. The MapLibre worker is loaded with `setWorkerUrl`, and the pan limit is
    inset from the antimeridian, because a span of about 360° pinned the centre to lng 180. The first view fits the
    continents. A headless screenshot confirmed land over the animated sea. Next: the owner reviews it in the browser.
  - History of that bug: the owner only saw water, no land.
    - Already fixed: the water layer now uses its own VAO and covers the whole viewport (commit 1f59bba).
    - Still pending, and the likely root cause: `/assets/maplibre-gl-worker.mjs` returns 404 in the built web image,
      so the MapLibre worker never loads and no raster tile renders. Fix: `setWorkerUrl` with a Vite `?url` import.
      Also make the initial camera fit the imported continents, not the whole world square.
    - A coder subagent was working on both. Check `git log` on `feat/world-layout` to see if it finished, and if not,
      do it.
  - After the fix: `docker compose up -d --build --wait web`, ask the owner to reload with Ctrl+F5, and review
    against `specs/changes/world-layout/validation.md`. Then archive the change (see the `sdd` skill, validate mode),
    merge it into `main` and fold its spec-delta into `specs/capabilities/`.

## Update 2026-12-04
The next session starts from `.me/NEXT_PROMPT.md`: clean the Zephras coasts and stop the 404 tile requests
(diagnosis in `.me/research/coast-edges/findings.md`), then review annotations on the map (the owner draws and
comments, agents read them as JSON from the API), then the 3D prototype.

## Next (owner's order)
1. Get the map showing, then the owner reviews the animations and both continents.
2. The 3D prototype on the Eastern Kingdoms (roadmap Phase 1b): one MapLibre map that tilts, with a DEM baked from the
   ADT heights on a flat CRS. See `.me/research/3d-technique/findings.md`.
3. A documentation change: TSDoc and docstrings on every function, `eslint-plugin-jsdoc`, ruff D + pydoclint,
   pyright, and TypeDoc/pdoc through `mise run docs` (the rule is already in `AGENTS.md`).
4. Backlog: exact liquid types from `LiquidType.db2` (1338, 1339 and 1340 are unverified), per-liquid animations,
   a high-definition ground bake, Zephras Isle (map 2991).

## Owner preferences
- Smooth, animated, Google-Maps-like. Honest data labels.
- Coders: Haiku `coder` subagents, while the main agent plans and reviews.
- First slices: build checks only; unit tests come after the owner tries them.
- Research goes in `.me/research/<topic>/`.
- No PO reports in this repo.
- Commits are local only, never pushed unless the owner asks.

## Gotchas
- The `.idx` buckets and the headerless archive entries are explained in `.me/research/*/findings.md`.
- Never use `git commit -a` while a subagent is editing the repo: commit explicit paths only.
- The session export hook (`Stop` / `SubagentStop`) is in `~/.claude/settings.json`. Deny rules for `.me/sessions` are
  there too, but they weren't confirmed working yet.
