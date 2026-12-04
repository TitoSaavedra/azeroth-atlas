import type { AnnotationDto } from "../api/annotations";
import { log } from "../log";
import type { AnnotationKind, AnnotationStatus, AnnotationToolType } from "./annotation-geometry";
import type { LngLat } from "./world-geometry";

/**
 * 2D screen coordinate in CSS pixels relative to the map container.
 */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Minimal map projection & container interface consumed by {@link createAnnotationOverlay}.
 *
 * Keeps `maplibre-gl` decoupled from the annotation rendering and interaction layer.
 */
export interface AnnotationProjection {
  readonly container: HTMLElement;
  project(lngLat: LngLat): ScreenPoint;
  unproject(point: readonly [number, number]): LngLat;
}

/**
 * In-progress or unsaved draft annotation shape previewed on the canvas.
 */
export interface AnnotationDraftPreview {
  readonly toolType: AnnotationToolType;
  readonly lngLatPoints: readonly LngLat[];
}

/**
 * Callbacks emitted by {@link createAnnotationOverlay} for drawing completion, selection, and drag state.
 */
export interface AnnotationOverlayOptions {
  readonly onDraftComplete: (toolType: AnnotationToolType, lngLatPoints: LngLat[]) => void;
  readonly onSelect: (id: string) => void;
  readonly onCancel?: () => void;
  readonly onDragStateChange?: (dragging: boolean) => void;
}

/**
 * Handle returned by {@link createAnnotationOverlay} to manage state, hit-testing, and lifecycle.
 */
export interface AnnotationOverlayHandle {
  /**
   * Redraw the annotation overlay canvas for the current viewport and state.
   */
  render(): void;

  /**
   * Return the underlying `<canvas>` element for snapshot compositing.
   *
   * @returns The overlay `<canvas>` element.
   */
  getCanvas(): HTMLCanvasElement;

  /**
   * Tell whether saved annotations are currently set to visible.
   *
   * @returns True when saved annotations are visible.
   */
  isVisible(): boolean;

  /**
   * Tell whether a draft preview is currently present on the overlay.
   *
   * @returns True when a draft preview is active.
   */
  hasDraftPreview(): boolean;

  /**
   * Replace the list of saved annotations rendered on the overlay.
   *
   * @param items - Annotations ordered newest-first.
   */
  setAnnotations(items: readonly AnnotationDto[]): void;

  /**
   * Show or hide saved annotations on the overlay.
   *
   * @param visible - True to display saved annotations; false to hide them.
   */
  setVisible(visible: boolean): void;

  /**
   * Activate or clear the interactive drawing tool.
   *
   * @param tool - Active tool type, or `null` to return to inspect/pan mode.
   */
  setActiveTool(tool: AnnotationToolType | null): void;

  /**
   * Set or clear an unsaved draft preview shape (e.g. while the create drawer is open).
   *
   * @param draft - Draft preview coordinates, or `null` to clear.
   */
  setDraftPreview(draft: AnnotationDraftPreview | null): void;

  /**
   * Set or clear the highlighted annotation ID.
   *
   * @param id - Selected annotation ID, or `null`.
   */
  setSelectedId(id: string | null): void;

  /**
   * Find the topmost visible annotation under CSS pixel coordinate `(x, y)`.
   *
   * @param x - X coordinate in CSS pixels relative to the container.
   * @param y - Y coordinate in CSS pixels relative to the container.
   * @returns The topmost matching annotation, or `null` if none is hit.
   */
  hitTest(x: number, y: number): AnnotationDto | null;

  /**
   * Handle a map click at CSS pixel `(x, y)` in inspect mode, selecting the topmost hit annotation if any.
   *
   * @param x - X coordinate in CSS pixels relative to the container.
   * @param y - Y coordinate in CSS pixels relative to the container.
   * @returns True if an annotation was hit and selected, false otherwise.
   */
  handleMapClick(x: number, y: number): boolean;

  /**
   * Unregister all event listeners and remove the overlay `<canvas>` from the DOM.
   */
  remove(): void;
}

/**
 * Resolved canvas stroke/fill style for rendering an annotation.
 */
export interface AnnotationVisualStyle {
  readonly stroke: string;
  readonly fill: string;
  readonly lineWidth: number;
  readonly haloStroke: string | null;
}

interface KindPalette {
  readonly hex: string;
  readonly rgb: string;
}

const KIND_PALETTE: Record<AnnotationKind | "default", KindPalette> = {
  bug: { hex: "#ff6b6b", rgb: "255, 107, 107" },
  visual: { hex: "#f5b841", rgb: "245, 184, 65" },
  idea: { hex: "#5fa8ff", rgb: "95, 168, 255" },
  question: { hex: "#c084fc", rgb: "192, 132, 252" },
  default: { hex: "#e8c468", rgb: "232, 196, 104" },
};

const RESOLVED_PALETTE: KindPalette = { hex: "#3fb950", rgb: "63, 185, 80" };
const DRAFT_COLOR_HEX = "#ffd166";
const DRAFT_COLOR_RGB = "255, 209, 102";

const PIN_RADIUS_PX = 8;
const PIN_SELECTED_RADIUS_PX = 10;
const PIN_HIT_RADIUS_PX = 14;
const EDGE_HIT_RADIUS_PX = 8;
const ARROW_HIT_RADIUS_PX = 10;
const ARROW_HEAD_LENGTH_PX = 14;
const ARROW_HEAD_ANGLE_RAD = Math.PI / 6;
const FREEHAND_START_THRESHOLD_PX = 12;
const FREEHAND_SAMPLE_STEP_PX = 8;
const POLYGON_CLOSE_SNAP_PX = 12;
const MIN_DRAG_DISTANCE_PX = 5;
const PIN_CLICK_MAX_MOVE_PX = 6;
const DUPLICATE_VERTEX_TOLERANCE_PX = 3;

/**
 * Resolve stroke, fill, line width, and optional selection halo for an annotation.
 *
 * @param kind - Optional annotation kind (`bug`, `visual`, `idea`, `question`, or `null`).
 * @param status - Lifecycle status (`open` or `resolved`).
 * @param selected - Whether this annotation is currently selected.
 * @returns Visual style parameters for 2D canvas drawing.
 */
export function annotationStyleFor(
  kind: AnnotationKind | null,
  status: AnnotationStatus,
  selected: boolean,
): AnnotationVisualStyle {
  if (status === "resolved") {
    return {
      stroke: `rgba(${RESOLVED_PALETTE.rgb}, ${selected ? 0.9 : 0.6})`,
      fill: `rgba(${RESOLVED_PALETTE.rgb}, ${selected ? 0.22 : 0.1})`,
      lineWidth: selected ? 3 : 2,
      haloStroke: selected ? "rgba(255, 255, 255, 0.9)" : null,
    };
  }
  const palette = kind ? KIND_PALETTE[kind] : KIND_PALETTE.default;
  return {
    stroke: palette.hex,
    fill: `rgba(${palette.rgb}, ${selected ? 0.28 : 0.18})`,
    lineWidth: selected ? 3 : 2,
    haloStroke: selected ? "rgba(255, 255, 255, 0.95)" : null,
  };
}

/**
 * Compute squared Euclidean distance between two 2D points.
 *
 * @param ax - First point X.
 * @param ay - First point Y.
 * @param bx - Second point X.
 * @param by - Second point Y.
 * @returns Squared distance in pixels^2.
 */
export function distanceSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

/**
 * Compute squared shortest distance from point `(px, py)` to segment `(ax, ay)-(bx, by)`.
 *
 * @param px - Query point X.
 * @param py - Query point Y.
 * @param ax - Segment start X.
 * @param ay - Segment start Y.
 * @param bx - Segment end X.
 * @param by - Segment end Y.
 * @returns Squared distance from the point to the closed segment.
 */
export function distanceToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) {
    return distanceSq(px, py, ax, ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  const projX = ax + t * abx;
  const projY = ay + t * aby;
  return distanceSq(px, py, projX, projY);
}

/**
 * Determine whether `(px, py)` lies inside the polygon `ring` via ray casting.
 *
 * @param px - Query point X.
 * @param py - Query point Y.
 * @param ring - Ordered polygon vertices in screen coordinates.
 * @returns True when the point is inside the polygon.
 */
export function isPointInPolygon(px: number, py: number, ring: readonly ScreenPoint[]): boolean {
  if (ring.length < 3) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const vi = ring[i]!;
    const vj = ring[j]!;
    const intersects =
      vi.y > py !== vj.y > py && px < ((vj.x - vi.x) * (py - vi.y)) / (vj.y - vi.y) + vi.x;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Test whether screen coordinate `(x, y)` hits the given annotation.
 *
 * @param annotation - Annotation DTO to test.
 * @param x - Query X coordinate in CSS pixels.
 * @param y - Query Y coordinate in CSS pixels.
 * @param project - Projection function converting `[lng, lat]` to CSS pixel coordinates.
 * @returns True if `(x, y)` hits the annotation shape within its tolerance radius.
 */
export function hitTestAnnotation(
  annotation: AnnotationDto,
  x: number,
  y: number,
  project: (lngLat: LngLat) => ScreenPoint,
): boolean {
  const geom = annotation.geometry.lngLat;
  if (geom.type === "Point") {
    const pt = project(geom.coordinates);
    return distanceSq(x, y, pt.x, pt.y) <= PIN_HIT_RADIUS_PX * PIN_HIT_RADIUS_PX;
  }

  if (geom.type === "LineString") {
    const coords = geom.coordinates;
    if (coords.length < 2) {
      return false;
    }
    const maxDistSq = ARROW_HIT_RADIUS_PX * ARROW_HIT_RADIUS_PX;
    for (let i = 0; i < coords.length - 1; i += 1) {
      const a = project(coords[i]!);
      const b = project(coords[i + 1]!);
      if (distanceToSegmentSq(x, y, a.x, a.y, b.x, b.y) <= maxDistSq) {
        return true;
      }
    }
    return false;
  }

  const outer = geom.coordinates[0];
  if (!outer || outer.length < 3) {
    return false;
  }
  const ring = outer.map((pt) => project(pt));
  if (isPointInPolygon(x, y, ring)) {
    return true;
  }
  const edgeMaxSq = EDGE_HIT_RADIUS_PX * EDGE_HIT_RADIUS_PX;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    if (distanceToSegmentSq(x, y, a.x, a.y, b.x, b.y) <= edgeMaxSq) {
      return true;
    }
  }
  return false;
}

/**
 * Find the topmost visible annotation hit at `(x, y)`.
 *
 * Annotations are stored newest-first (`items[0]` is newest) and rendered oldest-to-newest so newest shapes appear on
 * top; iterating `items` forward returns the visually topmost match.
 *
 * @param items - Annotations ordered newest-first.
 * @param x - Query X coordinate in CSS pixels.
 * @param y - Query Y coordinate in CSS pixels.
 * @param project - Projection function converting `[lng, lat]` to CSS pixel coordinates.
 * @returns The topmost matching annotation, or `null` if none matches.
 */
export function findTopmostHitAnnotation(
  items: readonly AnnotationDto[],
  x: number,
  y: number,
  project: (lngLat: LngLat) => ScreenPoint,
): AnnotationDto | null {
  for (const item of items) {
    if (hitTestAnnotation(item, x, y, project)) {
      return item;
    }
  }
  return null;
}

function rectCornerLngLats(p0: LngLat, p1: LngLat): LngLat[] {
  const minLng = Math.min(p0[0], p1[0]);
  const maxLng = Math.max(p0[0], p1[0]);
  const minLat = Math.min(p0[1], p1[1]);
  const maxLat = Math.max(p0[1], p1[1]);
  return [
    [minLng, maxLat],
    [maxLng, maxLat],
    [maxLng, minLat],
    [minLng, minLat],
  ];
}

function drawPin(
  ctx: CanvasRenderingContext2D,
  pt: ScreenPoint,
  style: AnnotationVisualStyle,
  selected: boolean,
): void {
  const radius = selected ? PIN_SELECTED_RADIUS_PX : PIN_RADIUS_PX;
  ctx.save();
  ctx.beginPath();
  ctx.arc(pt.x, pt.y, radius + 2, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(10, 14, 19, 0.72)";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = style.stroke;
  ctx.fill();
  ctx.lineWidth = selected ? 2.5 : 2;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(pt.x, pt.y, 2.2, 0, Math.PI * 2);
  ctx.fillStyle = "#0b0f14";
  ctx.fill();
  ctx.restore();
}

function drawPolygonRing(
  ctx: CanvasRenderingContext2D,
  ring: readonly ScreenPoint[],
  style: AnnotationVisualStyle,
  dashed: boolean,
): void {
  if (ring.length < 2) {
    return;
  }
  ctx.save();
  ctx.beginPath();
  const first = ring[0]!;
  ctx.moveTo(first.x, first.y);
  for (let i = 1; i < ring.length; i += 1) {
    const pt = ring[i]!;
    ctx.lineTo(pt.x, pt.y);
  }
  if (ring.length >= 3) {
    ctx.closePath();
    ctx.fillStyle = style.fill;
    ctx.fill();
  }
  if (dashed) {
    ctx.setLineDash([6, 4]);
  }
  if (style.haloStroke) {
    ctx.lineWidth = style.lineWidth + 2.5;
    ctx.strokeStyle = style.haloStroke;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
  ctx.lineWidth = style.lineWidth;
  ctx.strokeStyle = style.stroke;
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.restore();
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  tail: ScreenPoint,
  head: ScreenPoint,
  style: AnnotationVisualStyle,
  dashed: boolean,
): void {
  const dx = head.x - tail.x;
  const dy = head.y - tail.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-3) {
    return;
  }
  const angle = Math.atan2(dy, dx);
  const headLen = Math.min(ARROW_HEAD_LENGTH_PX, Math.max(8, len * 0.4));
  const shaftEndX = head.x - Math.cos(angle) * (headLen * 0.65);
  const shaftEndY = head.y - Math.sin(angle) * (headLen * 0.65);

  const leftX = head.x - headLen * Math.cos(angle - ARROW_HEAD_ANGLE_RAD);
  const leftY = head.y - headLen * Math.sin(angle - ARROW_HEAD_ANGLE_RAD);
  const rightX = head.x - headLen * Math.cos(angle + ARROW_HEAD_ANGLE_RAD);
  const rightY = head.y - headLen * Math.sin(angle + ARROW_HEAD_ANGLE_RAD);

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (dashed) {
    ctx.setLineDash([6, 4]);
  }

  if (style.haloStroke) {
    ctx.beginPath();
    ctx.moveTo(tail.x, tail.y);
    ctx.lineTo(shaftEndX, shaftEndY);
    ctx.lineWidth = style.lineWidth + 2.5;
    ctx.strokeStyle = style.haloStroke;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(tail.x, tail.y);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.lineWidth = style.lineWidth + 0.5;
  ctx.strokeStyle = style.stroke;
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(head.x, head.y);
  ctx.lineTo(leftX, leftY);
  ctx.lineTo(rightX, rightY);
  ctx.closePath();
  if (style.haloStroke) {
    ctx.lineWidth = 2;
    ctx.strokeStyle = style.haloStroke;
    ctx.stroke();
  }
  ctx.fillStyle = style.stroke;
  ctx.fill();
  ctx.restore();
}

/**
 * Create a pure 2D `<canvas>` annotation overlay mounted inside `projection.container`.
 *
 * Handles rendering saved annotations (color-coded by `kind`, dimmed green when `resolved`, highlighted when selected),
 * interactive drawing for `pin`, `rect`, `polygon` (click-vertex and freehand drag), and `arrow`, plus hit-testing on
 * map clicks when no drawing tool is active.
 *
 * @param projection - Map container and coordinate projection/unprojection adapter.
 * @param options - Callbacks for draft completion, annotation selection, cancellation, and drag locking.
 * @returns Overlay handle to update data, control drawing/selection, hit-test, and clean up.
 */
export function createAnnotationOverlay(
  projection: AnnotationProjection,
  options: AnnotationOverlayOptions,
): AnnotationOverlayHandle {
  const { container } = projection;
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
    log.warn("annotation overlay 2d context unavailable");
  }

  let annotations: readonly AnnotationDto[] = [];
  let visible = false;
  let activeTool: AnnotationToolType | null = null;
  let draftPreview: AnnotationDraftPreview | null = null;
  let selectedId: string | null = null;
  let removed = false;

  // Interactive drawing state
  let isPointerDown = false;
  let activePointerId: number | null = null;
  let downPoint: ScreenPoint | null = null;
  let downLngLat: LngLat | null = null;
  let currentLngLat: LngLat | null = null;
  let polygonPoints: LngLat[] = [];
  let hoverPoint: ScreenPoint | null = null;
  let isFreehand = false;
  let lastFreehandPoint: ScreenPoint | null = null;
  let dragLocked = false;

  function setDragLock(locked: boolean): void {
    if (dragLocked === locked) {
      return;
    }
    dragLocked = locked;
    options.onDragStateChange?.(locked);
  }

  function resetInProgressDrawing(): void {
    isPointerDown = false;
    activePointerId = null;
    downPoint = null;
    downLngLat = null;
    currentLngLat = null;
    polygonPoints = [];
    hoverPoint = null;
    isFreehand = false;
    lastFreehandPoint = null;
    setDragLock(false);
  }

  function shouldDisplayCanvas(): boolean {
    return visible || activeTool !== null || draftPreview !== null;
  }

  function syncCanvasInteraction(): void {
    const show = shouldDisplayCanvas();
    canvas.style.display = show ? "block" : "none";
    canvas.style.pointerEvents = activeTool !== null ? "auto" : "none";
    canvas.style.cursor = activeTool !== null ? "crosshair" : "";
  }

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

  function drawSavedAnnotation(context: CanvasRenderingContext2D, item: AnnotationDto): void {
    const selected = item.id === selectedId;
    const style = annotationStyleFor(item.kind, item.status, selected);
    const geom = item.geometry.lngLat;

    if (geom.type === "Point") {
      drawPin(context, projection.project(geom.coordinates), style, selected);
      return;
    }

    if (geom.type === "LineString") {
      if (geom.coordinates.length < 2) {
        return;
      }
      const tail = projection.project(geom.coordinates[0]!);
      const head = projection.project(geom.coordinates[geom.coordinates.length - 1]!);
      drawArrow(context, tail, head, style, false);
      return;
    }

    const outer = geom.coordinates[0];
    if (!outer || outer.length < 3) {
      return;
    }
    const ring = outer.map((pt) => projection.project(pt));
    drawPolygonRing(context, ring, style, false);
  }

  function drawPreviewShape(
    context: CanvasRenderingContext2D,
    toolType: AnnotationToolType,
    points: readonly LngLat[],
    liveHover: ScreenPoint | null,
  ): void {
    const previewStyle: AnnotationVisualStyle = {
      stroke: DRAFT_COLOR_HEX,
      fill: `rgba(${DRAFT_COLOR_RGB}, 0.22)`,
      lineWidth: 2.5,
      haloStroke: "rgba(10, 14, 19, 0.7)",
    };

    if (toolType === "pin" && points[0]) {
      drawPin(context, projection.project(points[0]), previewStyle, true);
      return;
    }

    if (toolType === "rect" && points.length >= 2) {
      const corners = rectCornerLngLats(points[0]!, points[1]!).map((pt) => projection.project(pt));
      drawPolygonRing(context, corners, previewStyle, true);
      return;
    }

    if (toolType === "arrow" && points.length >= 2) {
      const tail = projection.project(points[0]!);
      const head = projection.project(points[1]!);
      drawArrow(context, tail, head, previewStyle, true);
      return;
    }

    if (toolType === "polygon" && points.length >= 1) {
      const screenPts = points.map((pt) => projection.project(pt));
      const allPts = liveHover ? [...screenPts, liveHover] : screenPts;
      drawPolygonRing(context, allPts, previewStyle, true);
      for (const [idx, pt] of screenPts.entries()) {
        context.save();
        context.beginPath();
        context.arc(pt.x, pt.y, idx === 0 && screenPts.length >= 3 ? 5.5 : 3.5, 0, Math.PI * 2);
        context.fillStyle = idx === 0 ? "#ffffff" : DRAFT_COLOR_HEX;
        context.fill();
        context.lineWidth = 1.5;
        context.strokeStyle = "#0b0f14";
        context.stroke();
        context.restore();
      }
    }
  }

  function render(): void {
    if (removed) {
      return;
    }
    syncCanvasInteraction();
    if (!shouldDisplayCanvas()) {
      return;
    }
    const size = prepareCanvas();
    if (!size || !ctx) {
      return;
    }

    if (visible) {
      // Draw oldest-to-newest so newest annotations render on top.
      for (let i = annotations.length - 1; i >= 0; i -= 1) {
        const item = annotations[i];
        if (item) {
          drawSavedAnnotation(ctx, item);
        }
      }
    }

    if (draftPreview) {
      drawPreviewShape(ctx, draftPreview.toolType, draftPreview.lngLatPoints, null);
    }

    if (activeTool === "rect" && isPointerDown && downLngLat && currentLngLat) {
      drawPreviewShape(ctx, "rect", [downLngLat, currentLngLat], null);
    } else if (activeTool === "arrow" && isPointerDown && downLngLat && currentLngLat) {
      drawPreviewShape(ctx, "arrow", [downLngLat, currentLngLat], null);
    } else if (activeTool === "polygon" && polygonPoints.length > 0) {
      drawPreviewShape(ctx, "polygon", polygonPoints, isFreehand ? null : hoverPoint);
    }
  }

  function localPointFromPointer(event: PointerEvent | MouseEvent): ScreenPoint {
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  function finishPolygon(): void {
    if (polygonPoints.length < 3) {
      return;
    }
    const completed = [...polygonPoints];
    resetInProgressDrawing();
    render();
    options.onDraftComplete("polygon", completed);
  }

  function handlePointerDown(event: PointerEvent): void {
    if (removed || activeTool === null || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const pt = localPointFromPointer(event);
    const lngLat = projection.unproject([pt.x, pt.y]);

    isPointerDown = true;
    activePointerId = event.pointerId;
    downPoint = pt;
    downLngLat = lngLat;
    currentLngLat = lngLat;
    isFreehand = false;
    lastFreehandPoint = pt;

    if (typeof canvas.setPointerCapture === "function") {
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch (error) {
        log.warn("pointer capture failed on annotation canvas", { err: error });
      }
    }

    if (activeTool === "rect" || activeTool === "arrow" || activeTool === "polygon") {
      setDragLock(true);
    }
    render();
  }

  function handlePointerMove(event: PointerEvent): void {
    if (removed || activeTool === null) {
      return;
    }
    const pt = localPointFromPointer(event);
    hoverPoint = pt;

    if (!isPointerDown || activePointerId !== event.pointerId) {
      if (activeTool === "polygon" && polygonPoints.length > 0) {
        render();
      }
      return;
    }

    event.preventDefault();
    const lngLat = projection.unproject([pt.x, pt.y]);
    currentLngLat = lngLat;

    if (activeTool === "polygon" && downPoint) {
      if (!isFreehand) {
        const moved = Math.hypot(pt.x - downPoint.x, pt.y - downPoint.y);
        if (moved > FREEHAND_START_THRESHOLD_PX) {
          isFreehand = true;
          if (polygonPoints.length === 0 && downLngLat) {
            polygonPoints.push(downLngLat);
          }
          polygonPoints.push(lngLat);
          lastFreehandPoint = pt;
        }
      } else if (lastFreehandPoint) {
        const step = Math.hypot(pt.x - lastFreehandPoint.x, pt.y - lastFreehandPoint.y);
        if (step >= FREEHAND_SAMPLE_STEP_PX) {
          polygonPoints.push(lngLat);
          lastFreehandPoint = pt;
        }
      }
    }

    render();
  }

  function handlePointerUp(event: PointerEvent): void {
    if (removed || activeTool === null || !isPointerDown || activePointerId !== event.pointerId) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const pt = localPointFromPointer(event);
    const lngLat = projection.unproject([pt.x, pt.y]);

    if (typeof canvas.releasePointerCapture === "function") {
      try {
        if (canvas.hasPointerCapture?.(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId);
        }
      } catch (error) {
        log.warn("pointer release failed on annotation canvas", { err: error });
      }
    }

    const startPt = downPoint;
    const startLngLat = downLngLat;
    const dragDist = startPt ? Math.hypot(pt.x - startPt.x, pt.y - startPt.y) : 0;

    isPointerDown = false;
    activePointerId = null;
    setDragLock(false);

    if (activeTool === "pin") {
      resetInProgressDrawing();
      if (dragDist <= PIN_CLICK_MAX_MOVE_PX) {
        render();
        options.onDraftComplete("pin", [lngLat]);
      } else {
        render();
      }
      return;
    }

    if (activeTool === "rect") {
      resetInProgressDrawing();
      render();
      if (startLngLat && dragDist >= MIN_DRAG_DISTANCE_PX) {
        options.onDraftComplete("rect", [startLngLat, lngLat]);
      }
      return;
    }

    if (activeTool === "arrow") {
      resetInProgressDrawing();
      render();
      if (startLngLat && dragDist >= MIN_DRAG_DISTANCE_PX) {
        options.onDraftComplete("arrow", [startLngLat, lngLat]);
      }
      return;
    }

    if (activeTool === "polygon") {
      if (isFreehand) {
        isFreehand = false;
        if (polygonPoints.length >= 3) {
          finishPolygon();
        } else {
          resetInProgressDrawing();
          render();
        }
        return;
      }

      // Click-to-add-vertex mode: snap to first vertex to close when >= 3 vertices exist.
      if (polygonPoints.length >= 3) {
        const firstScreen = projection.project(polygonPoints[0]!);
        const snapDist = Math.hypot(pt.x - firstScreen.x, pt.y - firstScreen.y);
        if (snapDist <= POLYGON_CLOSE_SNAP_PX) {
          finishPolygon();
          return;
        }
      }

      const last = polygonPoints[polygonPoints.length - 1];
      if (last) {
        const lastScreen = projection.project(last);
        if (Math.hypot(pt.x - lastScreen.x, pt.y - lastScreen.y) <= DUPLICATE_VERTEX_TOLERANCE_PX) {
          render();
          return;
        }
      }

      polygonPoints.push(lngLat);
      render();
    }
  }

  function handlePointerCancel(event: PointerEvent): void {
    if (activePointerId !== event.pointerId) {
      return;
    }
    resetInProgressDrawing();
    render();
  }

  function handleDoubleClick(event: MouseEvent): void {
    if (removed || activeTool !== "polygon") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (polygonPoints.length >= 3) {
      finishPolygon();
    }
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (removed || activeTool === null) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      resetInProgressDrawing();
      render();
      options.onCancel?.();
      return;
    }
    if (event.key === "Enter" && activeTool === "polygon" && polygonPoints.length >= 3) {
      event.preventDefault();
      finishPolygon();
    }
  }

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", handlePointerUp);
  canvas.addEventListener("pointercancel", handlePointerCancel);
  canvas.addEventListener("dblclick", handleDoubleClick);
  window.addEventListener("keydown", handleKeyDown);

  return {
    render,

    getCanvas(): HTMLCanvasElement {
      return canvas;
    },

    isVisible(): boolean {
      return visible;
    },

    hasDraftPreview(): boolean {
      return draftPreview !== null;
    },

    setAnnotations(items: readonly AnnotationDto[]): void {
      if (removed) {
        return;
      }
      annotations = items;
      render();
    },

    setVisible(nextVisible: boolean): void {
      if (removed || visible === nextVisible) {
        return;
      }
      visible = nextVisible;
      if (!visible && ctx && !shouldDisplayCanvas()) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      render();
    },

    setActiveTool(tool: AnnotationToolType | null): void {
      if (removed) {
        return;
      }
      if (activeTool === tool) {
        return;
      }
      resetInProgressDrawing();
      activeTool = tool;
      render();
    },

    setDraftPreview(draft: AnnotationDraftPreview | null): void {
      if (removed) {
        return;
      }
      draftPreview = draft;
      render();
    },

    setSelectedId(id: string | null): void {
      if (removed || selectedId === id) {
        return;
      }
      selectedId = id;
      render();
    },

    hitTest(x: number, y: number): AnnotationDto | null {
      if (removed || !visible) {
        return null;
      }
      return findTopmostHitAnnotation(annotations, x, y, (lngLat) => projection.project(lngLat));
    },

    handleMapClick(x: number, y: number): boolean {
      if (removed || activeTool !== null || !visible) {
        return false;
      }
      const hit = findTopmostHitAnnotation(annotations, x, y, (lngLat) => projection.project(lngLat));
      if (!hit) {
        return false;
      }
      options.onSelect(hit.id);
      return true;
    },

    remove(): void {
      if (removed) {
        return;
      }
      removed = true;
      resetInProgressDrawing();
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("pointercancel", handlePointerCancel);
      canvas.removeEventListener("dblclick", handleDoubleClick);
      window.removeEventListener("keydown", handleKeyDown);
      canvas.remove();
    },
  };
}
