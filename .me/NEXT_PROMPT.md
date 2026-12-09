# Next session prompt (paste it as is)

> Continue wow-map on branch `feat/world-layout`. Read `AGENTS.md`, `specs/` and `.me/HANDOFF.md` first. Talk to me in
> Spanish; everything in the repo stays in English. Never read `.me/sessions/`. Program through Haiku `coder`
> subagents: you plan, split the work, review and verify. Commits stay local, explicit paths only, never `git commit -a`.
>
> The working tree has a lot of uncommitted work (the Full HD bake `hd_bake.py`, the Zephras isle (map 2991) with
> `min_terrain_z = 200`, the water shader reduced to one `evalLiquid`, coast distance, grid overlay, and tests).
> Before anything else, run `mise run test` and `mise run check`, and commit that work in small logical commits.
>
> ## Part 1: clean coasts and no 404s (do this first)
>
> The diagnosis is in `.me/research/coast-edges/findings.md`, with the probe in `scripts/probe_coast_rim.py`.
> Read it whole.
>
> 1. **404s.** In `web/Caddyfile`, inside `handle_path /tiles/*`, answer **204** for a missing `*.webp` (`not file`
>    matcher + `respond 204`). MapLibre 6.18 draws a 204 as a transparent tile, with no error. Verify that panning over
>    open sea shows no 404 in the network panel, and that the land tiles still load with `Cache-Control` immutable.
> 2. **Black line and speckle on the Zephras coast.** The cause is `MCCV` vertex colour painted near 0 along the
>    island's outer wall (high ground, so `min_terrain_z` doesn't touch it), plus the hard `R,G,B <= 4` cut in
>    `_clear_void_black`.
>    - Make `bake_hd_adt` also return the 1024 × 1024 `MCCV` luminance (or a void mask), and in `encode_hd_adt` fade
>      alpha with `smoothstep(~0.15, ~0.6, mccv)`, **only on pixels connected to the transparent void** (flood fill
>      from alpha 0), so interior areas painted dark on purpose are kept.
>    - Replace the `<= 4` step with a soft ramp limited to void-connected pixels.
>    - Before `_save_webp`, bleed the edge colour into the transparent pixels (WebP 4:2:0 chroma fringe).
>    - First run the probe on a border ADT of Kalimdor (1) and the Eastern Kingdoms (0), to decide whether this applies
>      per map (through `Placement`) or to every map.
>    - Unit tests for the fade, the flood fill and the bleed. Re-bake 2991 (and the others if the scope is global),
>      rebuild the pyramid, `docker compose up -d --build --wait web`.
>    - Check `5/16/10` and `8/128/80`: no opaque pixels darker than ~40 touching transparency, and no speckle. Then ask
>      me to reload with Ctrl+F5.
> 3. Update `specs/changes/world-layout/spec-delta.md` and `validation.md` with both behaviours, and the research
>    findings with the result.
>
> ## Part 2: review annotations on the map (my feedback tool for agents)
>
> I want to select or draw on the map and leave a comment, so I can review visually. Agents then read my comments from
> the server as JSON, with enough context to act on them without asking me where or what I meant. Open it as its own
> SDD change (`specs/changes/review-annotations/`), add it to the roadmap, and show me the proposal before coding.
>
> - **Drawing tools** (a small toolbar, es/en i18n): a point (pin), a rectangle, a freehand or polygon outline, and an
>   arrow. Click an existing annotation to open, edit, resolve or delete it. A toggle hides or shows them all, and a
>   filter shows open or resolved.
> - **Comment**: free text, plus an optional kind (`bug`, `visual`, `idea`, `question`) and a status (`open`,
>   `resolved`). Keep the history (created and updated times, and a reply thread so an agent can answer "done in
>   <commit>").
> - **Context captured automatically on save**, so the JSON stands on its own:
>   - geometry in world-grid coordinates and in lng/lat, plus its bounding box;
>   - what is under it: the map id and name (0, 1, 2991…), the ADT(s) `x_y` in each map's own coordinates, the chunk
>     when it's small, and the z8 tile(s) `{z}/{x}/{y}`;
>   - the camera: center, zoom, bearing, pitch, and the 2D/3D mode once it exists;
>   - the visible layers and settings (water animation, grid overlay, language);
>   - the build: git commit and branch of the web app, `importedAtMs` and the import run of each map shown;
>   - the browser and viewport size;
>   - a PNG snapshot of the viewport with the drawing on top (stored as a file, referenced by URL in the JSON).
> - **Storage**: a PostGIS table through the API (Hono), with the geometry as a real `geometry` column. The snapshots
>   live in a local volume, never in git.
> - **Read API for agents**: `GET /api/annotations?status=open` (plus `GET /api/annotations/:id`) returns JSON with all
>   of the above, and `GET /api/annotations/:id/snapshot.png`. Also `POST /api/annotations/:id/replies` and
>   `PATCH .../status`, so an agent can answer and resolve. Document the JSON shape in the spec, and add a
>   `mise run annotations` task that prints the open ones, so any agent can read them from the terminal.
> - OpenTelemetry logs with `traceparent` like the rest, TSDoc on everything, unit tests for the geometry and context
>   capture, and API tests for the endpoints.
> - Add a line to `AGENTS.md`: before working on the map, read the open annotations (`mise run annotations`) and reply
>   or resolve the ones you fix.
>
> ## Part 3: the 3D prototype (roadmap Phase 1b)
>
> Only once I approve Parts 1 and 2 in the browser. Annotations must keep working in 3D (pinned to the terrain). Follow `specs/constitution/roadmap.md`, Phase 1b, and
> `.me/research/3d-technique/findings.md`. Open it as a new SDD change (`specs/changes/<name>/`: proposal, spec-delta,
> tasks, validation) on its own branch, after `feat/world-layout` is archived and merged.
>
> <!-- Paste your 3D prompt here, below this line. -->
