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

    ctx.lineWidth = 1;

    for (let x = startX; x <= endX; x += step) {
      const p0 = map.project(cellToLngLat(x, visMinY, sizeAdt));
      const p1 = map.project(cellToLngLat(x, visMaxY, sizeAdt));

      ctx.strokeStyle = x % MAJOR_STEP_ADT === 0 ? MAJOR_LINE_COLOR : MINOR_LINE_COLOR;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();

      const labelX = intersectHorizontal(p0.x, p0.y, p1.x, p1.y, X_LABEL_Y_PX);
      if (labelX !== null && labelX >= 20 && labelX <= width - 16) {
        xLabels.push({ text: String(x), x: labelX + 3 });
      }
    }

    for (let y = startY; y <= endY; y += step) {
      const p0 = map.project(cellToLngLat(visMinX, y, sizeAdt));
      const p1 = map.project(cellToLngLat(visMaxX, y, sizeAdt));

      ctx.strokeStyle = y % MAJOR_STEP_ADT === 0 ? MAJOR_LINE_COLOR : MINOR_LINE_COLOR;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();

      const labelY = intersectVertical(p0.x, p0.y, p1.x, p1.y, Y_LABEL_X_PX);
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
      map.off("mousemove", handleMouseMove);
      map.off("mouseout", handleMouseOut);
      canvas.remove();
    },
  };
}
