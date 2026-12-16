import type { LegDto, RouteResponseDto, RouteVariantDto, VariantKind } from "@wowmap/api-client";
import type { RouteOverlayInput, RouteOverlayLeg, RouteOverlayPiece, RouteOverlayStop } from "../engine-bridge";

/**
 * Resolve a requested variant kind in `response.variants`, following `sameAs` links while guarding against cycles.
 *
 * @param variants - Variants returned by `POST /api/route`.
 * @param kind - Desired variant kind.
 * @returns The concrete variant holding the legs to draw, or `null` when absent or unresolvable.
 */
function resolveVariant(variants: readonly RouteVariantDto[], kind: VariantKind): RouteVariantDto | null {
  const visited = new Set<VariantKind>();
  let currentKind: VariantKind = kind;
  for (;;) {
    if (visited.has(currentKind)) {
      return null;
    }
    visited.add(currentKind);
    const found = variants.find((variant) => variant.kind === currentKind);
    if (found === undefined) {
      return null;
    }
    if (found.sameAs === null) {
      return found;
    }
    currentKind = found.sameAs;
  }
}

/**
 * Convert one C5 leg DTO into a route overlay leg with `Float64Array` pieces and warning highlight ranges.
 *
 * @param leg - Leg from the selected variant.
 * @returns Overlay leg preserving piece order and warning index ranges.
 */
function toOverlayLeg(leg: LegDto): RouteOverlayLeg {
  const pieces: RouteOverlayPiece[] = leg.polyline3d.map((piece) => ({
    mapId: piece.mapId,
    points: Float64Array.from(piece.coords),
  }));
  const highlightRanges: { readonly from: number; readonly to: number }[] = [];
  for (const warning of leg.warnings) {
    if (warning.fromIndex !== null && warning.toIndex !== null) {
      highlightRanges.push({ from: warning.fromIndex, to: warning.toIndex });
    }
  }
  const overlayLeg: RouteOverlayLeg = {
    mode: leg.mode,
    geometry: leg.geometry,
    pieces,
    highlightRanges,
  };
  return overlayLeg;
}

/**
 * Adapt a C5 `POST /api/route` response and selected variant kind into a {@link RouteOverlayInput} for the engine.
 *
 * Follows `sameAs` links to draw the referenced variant's legs. Returns `null` when `kind` is neither present in
 * `response.variants` nor resolvable through `sameAs`.
 *
 * @param response - 200 response body from `POST /api/route`.
 * @param kind - Selected variant kind.
 * @returns Overlay input ready for `EngineBridge.setRoute`, or `null` when the variant is unavailable.
 */
export function toOverlayInput(response: RouteResponseDto, kind: VariantKind): RouteOverlayInput | null {
  const resolved = resolveVariant(response.variants, kind);
  if (resolved === null) {
    return null;
  }
  const legs: RouteOverlayLeg[] = resolved.legs.map((leg) => toOverlayLeg(leg));
  const stops: RouteOverlayStop[] = response.stops.map((stop) => ({
    mapId: stop.input.mapId,
    requested: {
      x: stop.input.x,
      y: stop.input.y,
      z: stop.input.z,
    },
    snapped: {
      x: stop.snapped.x,
      y: stop.snapped.y,
      z: stop.snapped.z,
    },
    stub: stop.stub !== null,
  }));
  const input: RouteOverlayInput = { legs, stops };
  return input;
}
