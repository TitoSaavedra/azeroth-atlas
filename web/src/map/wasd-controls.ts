/**
 * Pure WASD keyboard map-panning math, editable-target guard, and `requestAnimationFrame` controller.
 * Keeps zero `maplibre-gl` imports so the panning rules can be unit-tested independently.
 */

/** Default camera pan speed in CSS pixels per second. */
export const DEFAULT_WASD_SPEED_PX_PER_SEC = 650;

/** Speed multiplier applied while a `Shift` key is held down. */
export const WASD_BOOST_MULTIPLIER = 2.0;

/** Maximum per-frame time delta in seconds, preventing large jumps after tab switches. */
export const MAX_WASD_DT_SECONDS = 0.1;

const WASD_KEY_VECTORS: ReadonlyMap<string, readonly [number, number]> = new Map([
  ["KeyW", [0, -1]],
  ["KeyS", [0, 1]],
  ["KeyA", [-1, 0]],
  ["KeyD", [1, 0]],
]);

const EDITABLE_TAG_NAMES: ReadonlySet<string> = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Minimal camera target surface required by {@link createWasdControls}.
 */
export interface WasdPanTarget {
  /**
   * Pan the map by a pixel offset `[dx, dy]`.
   *
   * @param offset - Horizontal and vertical screen-pixel delta.
   * @param options - Optional animation configuration.
   */
  panBy(offset: [number, number], options?: { animate?: boolean }): void;
}

/**
 * Lifecycle handle returned by {@link createWasdControls}.
 */
export interface WasdControlsHandle {
  /**
   * Stop any active animation frame loop and detach all global keyboard/window listeners.
   */
  remove(): void;
}

/**
 * Compute the screen-space `[dx, dy]` pixel pan delta for one frame from currently held WASD keys.
 *
 * Opposing keys (`KeyW` + `KeyS`, `KeyA` + `KeyD`) cancel out, diagonal movement is normalized by
 * `1 / Math.SQRT2`, `boost` doubles the speed, and `dtSeconds` is clamped to at most
 * {@link MAX_WASD_DT_SECONDS} so background tab switches never cause sudden camera jumps.
 *
 * @param keys - Set of currently held `KeyboardEvent.code` values (e.g. `"KeyW"`, `"KeyD"`).
 * @param dtSeconds - Elapsed time since the previous frame in seconds.
 * @param speedPxPerSec - Base pan speed in CSS pixels per second. Defaults to {@link DEFAULT_WASD_SPEED_PX_PER_SEC}.
 * @param boost - When `true`, multiplies speed by {@link WASD_BOOST_MULTIPLIER}. Defaults to `false`.
 * @returns Screen-space `[dx, dy]` pixel offset ready for `panBy`.
 */
export function computeWasdPanDelta(
  keys: ReadonlySet<string>,
  dtSeconds: number,
  speedPxPerSec = DEFAULT_WASD_SPEED_PX_PER_SEC,
  boost = false,
): [number, number] {
  if (!Number.isFinite(dtSeconds) || dtSeconds <= 0 || !Number.isFinite(speedPxPerSec) || speedPxPerSec <= 0) {
    return [0, 0];
  }

  let dx = 0;
  let dy = 0;
  for (const code of keys) {
    const vector = WASD_KEY_VECTORS.get(code);
    if (vector !== undefined) {
      dx += vector[0];
      dy += vector[1];
    }
  }

  if (dx === 0 && dy === 0) {
    return [0, 0];
  }

  const clampedDt = Math.min(dtSeconds, MAX_WASD_DT_SECONDS);
  const effectiveSpeed = boost ? speedPxPerSec * WASD_BOOST_MULTIPLIER : speedPxPerSec;
  const normalization = dx !== 0 && dy !== 0 ? Math.SQRT1_2 : 1;
  const distance = effectiveSpeed * clampedDt * normalization;

  return [dx === 0 ? 0 : dx * distance, dy === 0 ? 0 : dy * distance];
}

/**
 * Tell whether an event target is an editable form control or `contentEditable` element where WASD
 * typing should not pan the map.
 *
 * @param target - Event target from a DOM keyboard event, or `null`.
 * @returns `true` for `INPUT`, `TEXTAREA`, `SELECT`, or elements with `isContentEditable === true`.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== "object") {
    return false;
  }

  const candidate = target as { readonly tagName?: unknown; readonly isContentEditable?: unknown };
  if (candidate.isContentEditable === true) {
    return true;
  }
  if (typeof candidate.tagName === "string" && EDITABLE_TAG_NAMES.has(candidate.tagName.toUpperCase())) {
    return true;
  }
  return false;
}

/**
 * Attach smooth WASD keyboard panning to `window` and drive `target.panBy` via `requestAnimationFrame`
 * only while at least one movement key is held down.
 *
 * @param target - Map-like target implementing `panBy`.
 * @returns Handle whose `remove()` method stops the animation loop and detaches all listeners.
 */
export function createWasdControls(target: WasdPanTarget): WasdControlsHandle {
  const heldKeys = new Set<string>();
  let shiftHeld = false;
  let rafId: number | null = null;
  let lastTimestampMs: number | null = null;
  let removed = false;

  const stopLoop = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastTimestampMs = null;
  };

  const step = (nowMs: number): void => {
    rafId = null;
    if (removed || heldKeys.size === 0) {
      lastTimestampMs = null;
      return;
    }

    const dtSeconds = lastTimestampMs === null ? 0 : Math.max(0, (nowMs - lastTimestampMs) / 1000);
    lastTimestampMs = nowMs;

    const [dx, dy] = computeWasdPanDelta(heldKeys, dtSeconds, DEFAULT_WASD_SPEED_PX_PER_SEC, shiftHeld);
    if (dx !== 0 || dy !== 0) {
      target.panBy([dx, dy], { animate: false });
    }

    if (!removed && heldKeys.size > 0) {
      rafId = window.requestAnimationFrame(step);
    }
  };

  const startLoop = (): void => {
    if (rafId !== null || removed || heldKeys.size === 0) {
      return;
    }
    lastTimestampMs = performance.now();
    rafId = window.requestAnimationFrame(step);
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (removed) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || isEditableTarget(event.target)) {
      return;
    }

    shiftHeld = event.shiftKey || event.code === "ShiftLeft" || event.code === "ShiftRight";
    if (!WASD_KEY_VECTORS.has(event.code)) {
      return;
    }

    heldKeys.add(event.code);
    startLoop();
  };

  const handleKeyUp = (event: KeyboardEvent): void => {
    if (removed) {
      return;
    }

    shiftHeld = event.shiftKey;
    if (WASD_KEY_VECTORS.has(event.code)) {
      heldKeys.delete(event.code);
      if (heldKeys.size === 0) {
        stopLoop();
      }
    }
  };

  const handleBlur = (): void => {
    heldKeys.clear();
    shiftHeld = false;
    stopLoop();
  };

  window.addEventListener("keydown", handleKeyDown);
  window.addEventListener("keyup", handleKeyUp);
  window.addEventListener("blur", handleBlur);

  return {
    /**
     * Stop any active animation frame loop and detach all global keyboard/window listeners.
     */
    remove(): void {
      if (removed) {
        return;
      }
      removed = true;
      heldKeys.clear();
      shiftHeld = false;
      stopLoop();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    },
  };
}
