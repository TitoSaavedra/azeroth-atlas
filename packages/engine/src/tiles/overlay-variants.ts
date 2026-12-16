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

/** Depth mode of the walkability drape: `"equal"` (flush by construction) or `"lift"` (fallback, 0.02 yd lift). */
export type DrapeDepthMode = "equal" | "lift";

/** Depth mode of the walkability drape: `"equal"` (flush by construction) or `"lift"` (fallback, 0.02 yd lift). */
export const DRAPE_DEPTH_MODE: DrapeDepthMode = "equal";

/** Depth comparison state and camera-ray lift for the walkability drape pass. */
export interface DrapeDepthState {
  /** Depth comparison function for the drape pipeline. */
  readonly depthCompare: GPUCompareFunction;
  /** Drape never writes depth so terrain depth remains authoritative. */
  readonly depthWriteEnabled: false;
  /** Distance in displayed yards to lift vertices toward the camera (`0` for `"equal"`, `0.02` for `"lift"`). */
  readonly liftYd: number;
}

/**
 * Returns the depth comparison state and camera-ray lift for the walkability drape pass.
 *
 * @param mode - Drape depth variant. Defaults to {@link DRAPE_DEPTH_MODE}.
 * @returns Depth compare function, `depthWriteEnabled: false`, and camera-ray lift in displayed yards.
 */
export function drapeDepthState(mode: DrapeDepthMode = DRAPE_DEPTH_MODE): DrapeDepthState {
  if (mode === "lift") {
    return { depthCompare: "greater-equal", depthWriteEnabled: false, liftYd: 0.02 };
  }
  return { depthCompare: "equal", depthWriteEnabled: false, liftYd: 0 };
}
