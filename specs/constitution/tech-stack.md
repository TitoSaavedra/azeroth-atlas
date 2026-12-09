# Tech stack

Rows marked **target** are defined by `specs/changes/webgpu-architecture/` and take effect when that change is merged.
Rows without the marker describe the live system.

## Live system

| Area | Choice | Constraint |
|---|---|---|
| Language and runtime | TypeScript (strict) on Node for the API | `tsc --noEmit` passes |
| API | Hono | Listens on `127.0.0.1:3102` |
| Database | PostgreSQL 17 with PostGIS (`postgis/postgis:17-3.5`) | Single source for content and user data; loopback `127.0.0.1:5433` |
| Tile files | Plain files in the volume `wowmap-tiles` | Not stored in the database |
| Importer | Python 3.12 with uv, package `wowread` (format readers) and `wowmap_import` (stages) | Read-only install access |
| Logging | OpenTelemetry, W3C trace context, JSON lines | Every request and step logs start, end and duration; no secrets in logs |
| Log viewer | Node built-ins, vanilla HTML and ES modules | Reads `.me/logs`, never writes |
| Container runtime | Docker Compose: `db`, `api`, `logs`, `importer` (profile `import`) | Ports on loopback only |
| Tool versions | mise: Node 26.6.0, pnpm 11.20.0, Python 3.12.13, uv 0.12.1 | Commands run as `mise run {task}` |
| Packages | pnpm workspace (`api`) | Lockfile committed |
| Tests | pytest (importer), vitest (API), `node --test` (log viewer) | `mise run test` runs all |
| Assets | WoW Forever `_forever_` only (WoW install, QuestieDB Forever, GatherMate2 forever, owner SavedVariables) | Other clients forbidden |

## Target

| Area | Choice | Constraint |
|---|---|---|
| Renderer | Own WebGPU engine, `packages/engine` (`@wowmap/engine`) | No MapLibre, three.js or deck.gl. No WebGL. |
| Browser support | WebGPU only: Chrome and Edge (Windows, macOS, ChromeOS, Android 12+), Firefox (Windows, macOS), Safari 26 | Without WebGPU: a translated message, no fallback |
| GPU texture formats | Per device: BC (`texture-compression-bc`), else ASTC, else ETC2 | No compressed format: RGBA8 within the VRAM budget, with a warning |
| Engine architecture | Interfaces, dependency injection in `createEngine`, pure modules, GPU adapters | No singletons; pure modules import no GPU or DOM API |
| Engine tests | vitest; Dawn-based `webgpu` package for headless GPU tests; Playwright for visual regression and the bench | Coverage >= 90% for pure TypeScript modules |
| UI | Svelte 5 SPA on Vite; shadcn-svelte (Bits UI); Tailwind CSS v4 with design tokens | Dark theme default; no SSR, no SvelteKit; Svelte 5 runes for UI state |
| UI boundary | `apps/web` imports `@wowmap/engine` and `@wowmap/api-client` through their entry points only | Enforced by ESLint boundary rules in `mise run check` |
| Text and labels | MSDF glyph atlases generated at build time, rendered in WGSL; icon atlas in KTX2 | Glyph set covers es and en, including accents and n with tilde |
| Textures | KTX2 (Basis UASTC + Zstd) for imagery, building textures and foliage pages | WebP only as fallback and export |
| Meshes | `WMB2` version 3, vertex and index streams compressed with meshoptimizer | Decoded in workers |
| Binary and JSON formats | Every format has a version field and a schema in `specs/formats/` | Readers reject unknown versions |
| Search | Postgres full-text search, `pg_trgm`, `unaccent`; typed endpoint in `@wowmap/api-client` | es and en configurations |
| Workers | Worker pool for fetch, decode, transcode and parse | `SharedArrayBuffer` only where measured; requires COOP and COEP |
| Importer | Rust Cargo workspace: `wowread` (pure parsers), `bakers` (pure transforms), `cli` (binary `wowmap-import`, I/O) | `wowread` and `bakers` perform no I/O; rayon for every stage |
| Importer impostor bake | wgpu (native), offscreen | Replaces moderngl |
| Importer logs | `tracing` with `tracing-opentelemetry`, JSON lines | Same keys and event names as the Python importer |
| Rust quality | clippy pedantic (warnings as errors), rustfmt, `#![deny(missing_docs)]` | Part of `mise run check` |
| TypeScript quality | ESLint flat config: typescript-eslint, eslint-plugin-jsdoc, boundary rules; `tsc` strict; WGSL validated at build | Part of `mise run check` |
| Serving | Caddy in Docker: HTTP/2 and HTTP/3, Brotli and Zstd, immutable caching for hashed assets and versioned tiles, COOP and COEP | Address `127.0.0.1:3100` |
| Development serving | Vite dev server on the host, same COOP and COEP headers | Docker keeps `db`, `api`, `logs`, `importer` |
| Monorepo tooling | pnpm workspaces and a Cargo workspace, both driven by mise tasks | No Turborepo or Nx |
| Routing (later) | Recast/Detour navmesh, built by the importer and served by the API | Not part of the current scope |

## Development workflow (target)

Defined by `specs/changes/webgpu-architecture/design.md`, section 20.

| Area | Choice | Constraint |
|---|---|---|
| Agent instructions | `AGENTS.md` at the root (canonical); `CLAUDE.md` contains `@AGENTS.md`; nested `AGENTS.md` per package and crate | Nested files hold commands and constraints of that package only; no spec text is copied |
| Gemini | `.gemini/settings.json` with `context.fileName: ["AGENTS.md"]` | No `GEMINI.md` copies |
| SDD | Repository scripts (`scripts/check-specs.mjs`) | No external SDD framework; OpenSpec-style deltas (`ADDED`, `MODIFIED`, `REMOVED` per capability) |
| Merged changes | Spec-delta merged into `specs/capabilities/`, then the change folder is deleted | No archive folder |
| Claude Code project config | `.claude/settings.json`, hooks, skills and subagents, committed; `.claude/settings.local.json` never committed | Deny rules for `.me/sessions/**` and the WoW install path |
| Claude hooks | `PreToolUse` guard (exit 2 on forbidden paths); `PostToolUse` on Edit and Write (format and lint the file); `Stop` runs `mise run check:fast` with a loop guard | Hooks are scripts in the repository |
| Subagents | Project agents in `.claude/agents/`: reviewer, test-writer, perf-profiler, spec-checker | Model and effort pinned in each file; no nested spawning; no `isolation: worktree` |
| Worktrees | `X:\Github\Personal\worktrees\wow-map\{name}` | Never inside the repository |
| Module boundaries | dependency-cruiser in CI (cycles, layer rules); eslint-plugin-boundaries in the editor | Both enforce the same rules |
| Rust guardrails | cargo-deny; `cargo metadata` crate-graph check | Pure crates stay pure |
| Coverage | At least 90% lines for pure TypeScript modules, `wowread` and `bakers` | Enforced by `mise run test` |
| Mutation testing | Stryker, incremental, on pure modules of `packages/engine` | Full run weekly, not per pull request |
| Commits | lefthook pre-commit (format, lint staged files, fast tests); commitlint with Conventional Commits | Hooks are not skipped |
| Hosted CI | GitHub Actions with `jdx/mise-action` | Runs `check`, `test`, `check-specs`, boundaries, `build` and the bundle-size budget; correctness only |
| Performance gate | `mise run bench` on the owner's GPU machine | Required before merging engine changes; not run by hosted CI |
| Pull request review | `anthropics/claude-code-action` on every pull request | Checks bugs, boundary violations, missing tests and docs, spec drift |
| Browser verification | Playwright and Playwright MCP; Chrome DevTools MCP for traces | Visual regression runs on the GPU machine |
| Library documentation | Context7 | Used before writing code that uses a library |
| GitHub access | `gh` CLI | No GitHub MCP server |
| Headless GPU tests | `webgpu` npm package (Dawn) in Node | Engine pipeline and pure tests |
| Telemetry | OpenTelemetry in UI, engine, API and Rust; `traceparent` end to end; local OpenTelemetry Collector (Docker) writes gitignored JSONL | `mise run traces` and `mise run logs:search` query it |

## Rules
- Every function, method and class has TSDoc (TypeScript) or a doc comment (Rust). Python keeps its docstrings.
- Every UI string is an i18n key with `es` and `en` in the same change. Spanish is neutral, without voseo.
- Every code identifier, file name, log message, comment, commit and task name is in English.
- Commits follow Conventional Commits. Each roadmap item is one branch and one change.
