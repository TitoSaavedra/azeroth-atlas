# Findings: LOD buildings and terrain in the WoW Forever client

Date: 2026-11-29. Client build 1.60.1.71139 (product `wowf`). The scan was read-only. The scripts are in `scripts/`.
They read CASC root, encoding and index the same way OpenMap's `casc.py` does, without numpy. Raw results (TSV files
with FileDataIDs and counts) and the community listfile are not kept here, because they are game- and
listfile-derived.

## Question
Does the client ship low-detail versions of buildings (WMO) and terrain that we can use for the top-down 3D view,
instead of simplifying everything ourselves with gltfpack?

## Answer
- **Buildings: only partly.** Most buildings still need our own simplification.
  - Root-level `*_lodN.wmo` files: 1,073 are in the listfile and none are in this build.
  - Group-level `*_NNN_lodN.wmo` files: 4,390 of the 42,824 listed are present (about 10%).
  - By WMO root `numLod`: 437 of the 1,417 decoded roots have `numLod` of 2 or more. By folder that is azeroth 21 of
    242, kalimdor 4 of 280, khazmodan 1 of 41 and northrend 3 of 44.
  - The major cities have no LOD at all: `stormwind.wmo` (281 groups, about 700k triangles), `ironforge.wmo`,
    `orgrimmar2.wmo` and `goldshireinn.wmo` all have `numLod` 0.
  - Where LOD exists, LOD1 is not really low poly. It keeps 40-65% of the base triangles. LOD2 keeps 25-32% and LOD3
    keeps 15-18%, but these ratios come from small samples.
- **Terrain: yes.** `_lod.adt` (and `_obj1.adt`) exist for the same 1,724 Eastern Kingdoms and Kalimdor tiles as the
  base ADTs. For example, `azeroth_32_48_lod.adt` has about 21.7k triangles. `azeroth.wdl` is present for far terrain.
- **wow.export cannot run in the importer.** It is an NW.js GUI app with no CLI or headless mode (the only argv flag
  is `--disable-auto-update`). Its "ADT LoD (1k)" option builds a texture atlas, not geometry. It exports WMO LOD
  groups only when "export WMO groups" is on, and it never writes root `_lodN.wmo` files.

## Pipeline consequences
1. The importer reads the client with **our own Python package (`wowread`)**, written from the wowdev.wiki format
   docs. These research scripts are throwaway probes: don't copy them into `wowread`. File names
   come from the community listfile, which the importer downloads once and keeps in its cache, never in git.
2. Buildings: if a WMO has `numLod` of 2 or more, use the LOD2 or LOD3 groups from GFID. For any group whose LOD
   entry is 0, fall back to the base group. For every other WMO, simplify the base groups with gltfpack.
3. Terrain: use the `_lod.adt` MLVH/MLVI mesh for the top-down 3D view, and WDL for distant terrain.
4. Doodads (M2): no LOD geometry found. Leave them out of the top-down view, or simplify them with gltfpack.

## Unverified
- Whether the `_lod.adt` heights are accurate enough compared to the base ADT. Check this before using it for the
  navmesh. The base ADT stays the routing source.
- The `_obj1.adt` MLMX/MLDX layouts: their values did not map to FileDataIDs.
- That the client actually loads every LOD file present in root.
