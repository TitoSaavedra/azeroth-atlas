# Tasks: clean-map-style

- [x] Add `MapStyle` state with persisted clean default and effective tree visibility.
- [x] Default the FPS badge to hidden.
- [x] Add the `Style: Map / Realistic` segmented control and the disabled Trees row hint (es/en).
- [x] Add flat building shading that skips texture fetches and keeps per-material colours.
- [x] Add the calm liquid detail uniform and fade surf, foam, glints and Maelstrom foam.
- [x] Wire style changes through `WorldMap` / `world-map.ts` (buildings, water and hillshade).
- [x] Unit-test style persistence/validation and flat shading.
- [x] Update the roadmap.
- [ ] Owner reviews the clean style in the browser (`Ctrl+F5`) and the realistic style still looks unchanged.
- [ ] Archive the change and merge the spec delta into `specs/capabilities/map-viewer/spec.md`.
