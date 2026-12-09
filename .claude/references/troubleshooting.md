# Troubleshooting: historical Lessons Learned

Passive reference, reached from root `AGENTS.md` "Lessons Learned". Holds cross-cutting Lessons Learned entries moved out of root to stay within the root line budget; root retains active entries and one line naming entries moved here.

- **Format**: every entry follows `.claude/references/lessons-learned-format.md` (symptom-first title, Symptom, Root cause, What to check, Reference). Entries move here verbatim; never rewrite one while moving it.
- **Search first**: before diagnosing a local or cross-service failure, grep this file for the symptom (error text, exit code, component name).
- **Subproject lessons** stay in the subproject's `AGENTS.md` or its `cookbooks/`, not here.

---

<!-- Add entries below this line. The skill never edits below. -->

### Dark coast halo on elevated islands from void-connected `MCCV` vertex tint

- **Symptom**: Elevated island coasts (Isla Zephras, map `2991`) show a 20-50 px near-black rim with salt-and-pepper speckle at z8 even when `min_terrain_z` masks out the sea floor.
- **Root cause**: Game designers painted `MCCV` vertex colors down to `~0` along the island's outer wall (339-490 yd high), so height masking skipped it; applying a global `MCCV` fade instead of a per-map setting eats into legitimate dark interior terrain on Kalimdor and Eastern Kingdoms.
- **What to check**:
  - `importer/src/wowmap_import/world.py`: keep `mccv_void_fade` scoped per map on `Placement` (`(0.15, 0.6)` for map `2991`, `None` for maps `0` and `1`).
  - `importer/src/wowmap_import/tiles.py`: `_fade_void_mccv` flood-fills 4-connected pixels from transparent void/borders only, and `_bleed_edge_rgb` dilates edge RGB under `alpha == 0` before WebP encoding to prevent YUV chroma fringing.
- **Reference**: `.me/research/coast-edges/findings.md`
