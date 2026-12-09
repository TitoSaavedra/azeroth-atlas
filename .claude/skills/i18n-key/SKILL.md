---
name: i18n-key
description: Add or change a user-visible UI string as an i18n key with both es and en in the same change, then run the parity test. Use whenever a label, message, tooltip or error text is added to apps/web or to a translated engine error.
disable-model-invocation: true
---

# i18n key

Rule (`AGENTS.md`, `tech-stack.md`): no visible text lives in code. Every key has an `es` and an `en` value in the
same change. Spanish is neutral and never uses voseo: "puedes", "elige", "abre" (not "podés", "elegí").

## Steps
1. Find the catalogs: `apps/web/src` holds `es.json` and `en.json` (search with Glob; do not search `node_modules`).
2. Choose a key in English, dot-separated and lower camel case, grouped by surface, for example
   `options.buildings.label` or `unsupported.webgpu.body`.
3. Add the key to **both** catalogs in the same edit. Keep both files in the same key order.
4. In the component, reference the key through the translation function. Do not concatenate translated fragments;
   use placeholders with named parameters.
5. Engine error codes map to keys in the UI layer, never in `packages/engine`, which stays free of text.
6. Run the parity test: `mise run test` (the `i18n` test in `apps/web` compares both catalogs). Also run
   `mise run check:fast`.

## Checks before you finish
- No key is missing in one catalog.
- No string literal of user-visible text remains in the changed component.
- Spanish text is neutral and without voseo.
