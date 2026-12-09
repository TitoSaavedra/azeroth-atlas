# AGENTS.md (apps/web)

Svelte 5 SPA on Vite, with shadcn-svelte and Tailwind CSS v4. UI only: the renderer and the API client are reached
through their package entry points. The root `AGENTS.md` rules apply here too.

Specs: `specs/changes/webgpu-architecture/design.md` (sections 15 and 17), `specs/capabilities/map-ui/spec.md`.

## Commands (run from the repository root)
- `mise run dev`: Vite dev server on the host, with COOP and COEP headers.
- `mise run build`: production build into `apps/web/dist`.
- `mise run typecheck`, `mise run lint`, `mise run format:check`: static checks.
- `mise run test`: unit and component tests, including the i18n parity test.
- `mise run bundle-size`: shell budget (150 KB gzip).
- `mise run bench`: Elwynn scenario, GPU machine only.

## Hard constraints
- Import `@wowmap/engine` and `@wowmap/api-client` through their entry points (`index.ts`) only.
- `EngineBridge` is the only module that imports `@wowmap/engine`. The engine loads as a lazy chunk.
- Components never mutate engine objects; engine state arrives as typed events.
- Never import from `api/` or `db/`.
- Use Svelte 5 runes for UI state. No SvelteKit, no SSR.
- Every UI string is an i18n key with `es` and `en` in the same change (skill `i18n-key`).
- Spanish is neutral and has no voseo.
- Every function, class and method has TSDoc.
- Telemetry: OpenTelemetry in the UI; `traceparent` only on `/api/` requests; no secrets in logs.
