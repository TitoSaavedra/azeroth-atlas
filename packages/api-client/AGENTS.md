# AGENTS.md (packages/api-client)

`@wowmap/api-client`: typed client for the `/api` routes and their DTO types. The root `AGENTS.md` rules apply here too.

Specs: `specs/changes/webgpu-architecture/design.md` (sections 2 and 16), and the API capabilities under
`specs/capabilities/`.

## Commands (run from the repository root)
- `mise run typecheck`, `mise run lint`, `mise run boundaries`: static checks.
- `mise run test`: vitest.

## Layout
- `src/index.ts`: the only public entry. Everything else is internal.

## Hard constraints
- Imports DTO types only. Never imports `apps/web`, `@wowmap/engine` or `api/`.
- `apps/web` imports `src/index.ts` only.
- Every function, class and method has TSDoc with parameters, return value and errors.
- A DTO change changes the matching API route and its tests in the same change.
- `search(query, lang, limit)` takes `lang` as `es` or `en` and returns typed results.
- Requests to `/api/` carry a `traceparent` header. No secrets or personal data in logs.
