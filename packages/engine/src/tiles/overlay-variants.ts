/**
 * Settings places of the overlay and pick variants that the GPU probes may change (LC32). This module is pure.
 */

/** Where the pick reads depth: `"depth-copy"` (depth texture copy) or `"r32float"` (fallback colour attachment). */
export type PickDepthSource = "depth-copy" | "r32float";

/** Where the pick reads depth: `"depth-copy"` (depth texture copy) or `"r32float"` (fallback colour attachment). */
export const PICK_DEPTH_SOURCE: PickDepthSource = "depth-copy";
/**
 * Lists the colour targets of a pick pipeline for a depth source.
 *
 * @param source - Depth source variant. Defaults to {@link PICK_DEPTH_SOURCE}.
 * @returns `r32uint` for the id, plus `r32float` for the fragment depth when `source` is `"r32float"`.
 */
export function pickColorTargets(source: PickDepthSource = PICK_DEPTH_SOURCE): GPUColorTargetState[] {
  const targets: GPUColorTargetState[] = [{ format: "r32uint" }];
  if (source === "r32float") {
    targets.push({ format: "r32float" });
  }
  return targets;
}

/**
 * Names the fragment entry point of a pick pipeline for a depth source.
 *
 * @param source - Depth source variant. Defaults to {@link PICK_DEPTH_SOURCE}.
 * @returns `"fs_pick_depth"` when the fragment depth goes to a second attachment, else `"fs_pick"`.
 */
export function pickFragmentEntryPoint(source: PickDepthSource = PICK_DEPTH_SOURCE): "fs_pick" | "fs_pick_depth" {
  const entryPoint = source === "r32float" ? "fs_pick_depth" : "fs_pick";
  return entryPoint;
}
