import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import { log } from "../log";
import { gridStepForZoom, resolveCursorCell, type GridCursorInfo } from "./grid-math";
import { cellToLngLat, lngLatToCell, type PlacedMap } from "./world-geometry";

/** Colour of minor grid lines. */
const MINOR_LINE_COLOR = "rgba(255, 255, 255, 0.22)";

/** Colour of major grid lines drawn every 16 ADTs. */
const MAJOR_LINE_COLOR = "rgba(255, 255, 255, 0.42)";

/** Major grid line interval in ADT cells. */
const MAJOR_STEP_ADT = 16;

/** System monospace font for axis labels (no external font files). */
const LABEL_FONT = "11px ui-monospace, monospace";

/** Dark halo stroke around axis labels for legibility over both water and land. */
const LABEL_HALO_COLOR = "rgba(10, 14, 19, 0.85)";

/** Fill colour for axis labels. */
const LABEL_FILL_COLOR = "rgba(230, 237, 245, 0.92)";

/** Baseline Y coordinate for X-axis labels along the top edge of the canvas, in CSS pixels. */
const X_LABEL_Y_PX = 14;

/** X coordinate for Y-axis labels along the left edge of the canvas, in CSS pixels. */
const Y_LABEL_X_PX = 8;

/** Pitch threshold above which grid lines are subdivided to drape along 2.5D terrain relief. */
const MIN_PITCH_FOR_SUBDIVISION_DEG = 0.5;

/** Target subdivision interval in ADT cells when camera pitch is non-zero. */
const GRID_SUBDIVISION_STEP_ADT = 1;

/** Upper bound on projected segments per grid line to cap CPU projection cost. */
const MAX_SUBDIVISION_SEGMENTS = 64;

interface ProjectedPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Handle returned by {@link createGridOverlay} to toggle visibility and tear down DOM/event resources.
 */
export interface GridOverlayHandle {
  /**
   * Show or hide the coordinate grid overlay.
   *
   * @param visible - True to display the grid and emit cursor updates; false to clear, hide and emit `null`.
   */
  setVisible(visible: boolean): void;

  /**
   * Tell whether the coordinate grid overlay is currently visible.
   *
   * @returns True when visible, false otherwise.
   */
  isVisible(): boolean;

  /**
   * Return the underlying `<canvas>` element so snapshot capture can composite the grid when visible.
   *
   * @returns The grid overlay `<canvas>` element.
   */
  getCanvas(): HTMLCanvasElement;

  /**
   * Unregister MapLibre listeners and remove the overlay `<canvas>` from the DOM.
   */
  remove(): void;
}

/**
 * Compute the X coordinate where the line through `(x0, y0)-(x1, y1)` crosses `targetY`, or `null` when parallel.
 *
 * @param x0 - Segment start X in CSS pixels.
 * @param y0 - Segment start Y in CSS pixels.
 * @param x1 - Segment end X in CSS pixels.
 * @param y1 - Segment end Y in CSS pixels.
 * @param targetY - Horizontal scanline Y in CSS pixels.
 * @returns Intersection X coordinate, or `null` if the line is nearly horizontal.
 */
function intersectHorizontal(x0: number, y0: number, x1: number, y1: number, targetY: number): number | null {
  const dy = y1 - y0;
  if (Math.abs(dy) < 1e-3) {
    return null;
  }
  const t = (targetY - y0) / dy;
  return x0 + t * (x1 - x0);
}

/**
 * Compute the Y coordinate where the line through `(x0, y0)-(x1, y1)` crosses `targetX`, or `null` when parallel.
 *
 * @param x0 - Segment start X in CSS pixels.
 * @param y0 - Segment start Y in CSS pixels.
 * @param x1 - Segment end X in CSS pixels.
 * @param y1 - Segment end Y in CSS pixels.
 * @param targetX - Vertical scanline X in CSS pixels.
 * @returns Intersection Y coordinate, or `null` if the line is nearly vertical.
 */
function intersectVertical(x0: number, y0: number, x1: number, y1: number, targetX: number): number | null {
  const dx = x1 - x0;
  if (Math.abs(dx) < 1e-3) {
    return null;
  }
  const t = (targetX - x0) / dx;
  return y0 + t * (y1 - y0);
}

/**
 * Choose how many projected segments to split a grid line into so pitched 2.5D views follow terrain relief.
 *
 * @param spanAdt - Visible span of the grid line in ADT cells.
 * @param pitchDeg - Current camera pitch in degrees.
 * @returns `1` for flat 2D views, or `8..MAX_SUBDIVISION_SEGMENTS` when pitched.
 */
function subdivisionCount(spanAdt: number, pitchDeg: number): number {
  if (pitchDeg <= MIN_PITCH_FOR_SUBDIVISION_DEG || spanAdt <= 0) {
    return 1;
  }
  return Math.min(MAX_SUBDIVISION_SEGMENTS, Math.max(8, Math.ceil(spanAdt / GRID_SUBDIVISION_STEP_ADT)));
}

/**
 * Find the X coordinate where a projected polyline crosses `targetY`, preferring an actual segment crossing and
 * falling back to the chord between its endpoints.
 *
 * @param points - Ordered projected polyline points.
 * @param targetY - Horizontal scanline Y in CSS pixels.
 * @returns Crossing X coordinate, or `null` when parallel or fewer than two points exist.
 */
function polylineHorizontalCrossing(points: readonly ProjectedPoint[], targetY: number): number | null {
  if (points.length < 2) {
    return null;
  }
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if ((a.y <= targetY && b.y >= targetY) || (a.y >= targetY && b.y <= targetY)) {
      const hit = intersectHorizontal(a.x, a.y, b.x, b.y, targetY);
      if (hit !== null) {
        return hit;
      }
    }
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return intersectHorizontal(first.x, first.y, last.x, last.y, targetY);
}

/**
 * Find the Y coordinate where a projected polyline crosses `targetX`, preferring an actual segment crossing and
 * falling back to the chord between its endpoints.
 *
 * @param points - Ordered projected polyline points.
 * @param targetX - Vertical scanline X in CSS pixels.
 * @returns Crossing Y coordinate, or `null` when parallel or fewer than two points exist.
 */
function polylineVerticalCrossing(points: readonly ProjectedPoint[], targetX: number): number | null {
  if (points.length < 2) {
    return null;
  }
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if ((a.x <= targetX && b.x >= targetX) || (a.x >= targetX && b.x <= targetX)) {
      const hit = intersectVertical(a.x, a.y, b.x, b.y, targetX);
      if (hit !== null) {
        return hit;
      }
    }
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return intersectVertical(first.x, first.y, last.x, last.y, targetX);
}

/**
 * Stroke a projected polyline on the 2D overlay canvas.
 *
 * @param ctx - 2D canvas rendering context.
 * @param points - Ordered projected polyline points.
 * @param strokeStyle - CSS colour string for the line.
 */
function drawPolyline(ctx: CanvasRenderingContext2D, points: readonly ProjectedPoint[], strokeStyle: string): void {
  if (points.length < 2) {
    return;
  }
  ctx.strokeStyle = strokeStyle;
  ctx.beginPath();
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i]!;
    ctx.lineTo(pt.x, pt.y);
  }
  ctx.stroke();
}

/**
 * Draw an axis label with a dark halo so it stays legible over bright terrain and dark water.
 *
 * @param ctx - 2D canvas rendering context.
 * @param text - Label text to render.
 * @param x - Canvas X position in CSS pixels.
 * @param y - Canvas Y baseline position in CSS pixels.
 */
function drawAxisLabel(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  ctx.strokeText(text, x, y);
  ctx.fillText(text, x, y);
}

/**
 * Create a `<canvas>` coordinate grid overlay (`0..sizeAdt`) mounted inside `container` over `map`.
 *
 * Uses no external fonts or assets. Starts hidden (`visible = false`, `display: none`). When visible, redraws on
 * `move`, `zoom`, `resize`, and activation, and reports cursor world/ADT coordinates via `onCursor` on pointer moves.
 *
 * @param container - Map container element that hosts the overlay `<canvas>`.
 * @param map - MapLibre map instance used for projection and pointer/camera events.
 * @param sizeAdt - Side of the world square in ADT cells.
 * @param maps - Placed maps used to resolve continent-local ADT coordinates under the cursor.
 * @param onCursor - Callback invoked with resolved cursor info while hovering, or `null` on mouseout/hide.
 * @returns Handle to toggle grid visibility and remove the overlay.
 */
export function createGridOverlay(
  container: HTMLElement,
  map: MapLibreMap,
  sizeAdt: number,
  maps: readonly PlacedMap[],
  onCursor: (info: GridCursorInfo | null) => void,
): GridOverlayHandle {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.position = "absolute";
  canvas.style.inset = "0";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.pointerEvents = "none";
  canvas.style.zIndex = "2";
  canvas.style.display = "none";
  container.appendChild(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    log.warn("grid overlay 2d context unavailable");
  }

  let visible = false;
  let removed = false;

  /**
   * Synchronise backing-store dimensions with the container and clear the canvas.
   *
   * @returns CSS `{ width, height }` if positive and 2D context is available, otherwise `null`.
   */
  function prepareCanvas(): { width: number; height: number } | null {
    if (!ctx) {
      return null;
    }
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (width <= 0 || height <= 0) {
      return null;
    }
    const dpr = window.devicePixelRatio || 1;
    const backingWidth = Math.round(width * dpr);
    const backingHeight = Math.round(height * dpr);
    if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
      canvas.width = backingWidth;
      canvas.height = backingHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { width, height };
  }

  /**
   * Redraw all visible grid lines and axis labels for the current camera viewport and zoom.
   */
  function draw(): void {
    if (!visible || removed) {
      return;
    }
    const size = prepareCanvas();
    if (!size || !ctx) {
      return;
    }

    const { width, height } = size;
    const step = gridStepForZoom(map.getZoom());
    const bounds = map.getBounds();
    const [minCellXRaw, minCellYRaw] = lngLatToCell(bounds.getWest(), bounds.getNorth(), sizeAdt);
    const [maxCellXRaw, maxCellYRaw] = lngLatToCell(bounds.getEast(), bounds.getSouth(), sizeAdt);

    const visMinX = Math.max(0, Math.min(sizeAdt, Math.floor(minCellXRaw)));
    const visMaxX = Math.max(0, Math.min(sizeAdt, Math.ceil(maxCellXRaw)));
    const visMinY = Math.max(0, Math.min(sizeAdt, Math.floor(minCellYRaw)));
    const visMaxY = Math.max(0, Math.min(sizeAdt, Math.ceil(maxCellYRaw)));

    const startX = Math.max(0, Math.floor(minCellXRaw / step) * step);
    const endX = Math.min(sizeAdt, Math.ceil(maxCellXRaw / step) * step);
    const startY = Math.max(0, Math.floor(minCellYRaw / step) * step);
    const endY = Math.min(sizeAdt, Math.ceil(maxCellYRaw / step) * step);

    const xLabels: Array<{ text: string; x: number }> = [];
    const yLabels: Array<{ text: string; y: number }> = [];
    const pitch = map.getPitch();
    const ySpan = Math.max(0, visMaxY - visMinY);
    const xSpan = Math.max(0, visMaxX - visMinX);
    const ySegments = subdivisionCount(ySpan, pitch);
    const xSegments = subdivisionCount(xSpan, pitch);

    ctx.lineWidth = 1;

    for (let x = startX; x <= endX; x += step) {
      const points: ProjectedPoint[] = [];
      for (let i = 0; i <= ySegments; i += 1) {
        const y = visMinY + (ySpan * i) / ySegments;
        const pt = map.project(cellToLngLat(x, y, sizeAdt));
        points.push({ x: pt.x, y: pt.y });
      }
      drawPolyline(ctx, points, x % MAJOR_STEP_ADT === 0 ? MAJOR_LINE_COLOR : MINOR_LINE_COLOR);

      const labelX = polylineHorizontalCrossing(points, X_LABEL_Y_PX);
      if (labelX !== null && labelX >= 20 && labelX <= width - 16) {
        xLabels.push({ text: String(x), x: labelX + 3 });
      }
    }

    for (let y = startY; y <= endY; y += step) {
      const points: ProjectedPoint[] = [];
      for (let i = 0; i <= xSegments; i += 1) {
        const x = visMinX + (xSpan * i) / xSegments;
        const pt = map.project(cellToLngLat(x, y, sizeAdt));
        points.push({ x: pt.x, y: pt.y });
      }
      drawPolyline(ctx, points, y % MAJOR_STEP_ADT === 0 ? MAJOR_LINE_COLOR : MINOR_LINE_COLOR);

      const labelY = polylineVerticalCrossing(points, Y_LABEL_X_PX);
      if (labelY !== null && labelY >= 24 && labelY <= height - 6) {
        yLabels.push({ text: String(y), y: labelY - 3 });
      }
    }

    ctx.font = LABEL_FONT;
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = LABEL_HALO_COLOR;
    ctx.fillStyle = LABEL_FILL_COLOR;

    for (const label of xLabels) {
      drawAxisLabel(ctx, label.text, label.x, X_LABEL_Y_PX);
    }
    for (const label of yLabels) {
      drawAxisLabel(ctx, label.text, Y_LABEL_X_PX, label.y);
    }
  }

  function handleCameraChange(): void {
    draw();
  }

  function handleMouseMove(event: MapMouseEvent): void {
    if (!visible || removed) {
      return;
    }
    onCursor(resolveCursorCell(event.lngLat.lng, event.lngLat.lat, sizeAdt, maps));
  }

  function handleMouseOut(): void {
    if (!visible || removed) {
      return;
    }
    onCursor(null);
  }

  map.on("move", handleCameraChange);
  map.on("zoom", handleCameraChange);
  map.on("resize", handleCameraChange);
  map.on("terrain", handleCameraChange);
  map.on("mousemove", handleMouseMove);
  map.on("mouseout", handleMouseOut);

  return {
    setVisible(nextVisible: boolean): void {
      if (removed || visible === nextVisible) {
        return;
      }
      visible = nextVisible;
      if (visible) {
        canvas.style.display = "block";
        draw();
      } else {
        if (ctx) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
        canvas.style.display = "none";
        onCursor(null);
      }
      log.debug("world grid visibility changed", { visible });
    },

    isVisible(): boolean {
      return visible;
    },

    getCanvas(): HTMLCanvasElement {
      return canvas;
    },

    remove(): void {
      if (removed) {
        return;
      }
      removed = true;
      visible = false;
      map.off("move", handleCameraChange);
      map.off("zoom", handleCameraChange);
      map.off("resize", handleCameraChange);
      map.off("terrain", handleCameraChange);
      map.off("mousemove", handleMouseMove);
      map.off("mouseout", handleMouseOut);
      canvas.remove();
    },
  };
}
