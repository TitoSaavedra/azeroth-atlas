import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLoadTracker,
  LOAD_BAR_MIN_VISIBLE_MS,
  LOAD_BAR_SAFETY_TIMEOUT_MS,
  LOAD_BAR_SHOW_DELAY_MS,
} from "../src/state/load-tracker.svelte";

describe("createLoadTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("delays showing by 250ms, keeps progress monotonic, and respects 400ms min visible", () => {
    const tracker = createLoadTracker();
    tracker.register("map", "loading.map");
    tracker.register("buildings", "loading.buildings");

    tracker.update("map", { pending: 4, done: 1 });
    expect(tracker.state.visible).toBe(false);
    expect(tracker.state.activeLabelKey).toBe("loading.map");
    expect(tracker.state.progress).toBeCloseTo(0.2);

    // Total grows, ratio drops to 1/10 = 0.1, but progress stays monotonic at 0.2.
    tracker.update("buildings", { pending: 5, done: 0 });
    expect(tracker.state.progress).toBeCloseTo(0.2);
    expect(tracker.state.activeLabelKey).toBe("loading.buildings");

    vi.advanceTimersByTime(LOAD_BAR_SHOW_DELAY_MS);
    expect(tracker.state.visible).toBe(true);

    // Finish all work immediately; bar stays visible for at least 400ms.
    tracker.update("map", { pending: 0, done: 5 });
    tracker.update("buildings", { pending: 0, done: 5 });
    expect(tracker.state.progress).toBe(1);
    expect(tracker.state.visible).toBe(true);

    vi.advanceTimersByTime(LOAD_BAR_MIN_VISIBLE_MS);
    expect(tracker.state.visible).toBe(false);
    expect(tracker.state.progress).toBe(0);

    tracker.dispose();
  });

  it("closes stalled epochs after 30s safety timeout", () => {
    const tracker = createLoadTracker();
    tracker.register("foliage", "loading.foliage");
    tracker.update("foliage", { pending: 3, done: 1 });

    vi.advanceTimersByTime(LOAD_BAR_SHOW_DELAY_MS);
    expect(tracker.state.visible).toBe(true);

    vi.advanceTimersByTime(LOAD_BAR_SAFETY_TIMEOUT_MS);
    expect(tracker.state.totalPending).toBe(0);

    vi.advanceTimersByTime(LOAD_BAR_MIN_VISIBLE_MS);
    expect(tracker.state.visible).toBe(false);

    tracker.dispose();
  });

  it("recomputes totals when a source unregisters", () => {
    const tracker = createLoadTracker();
    const unregister = tracker.register("foliage", "loading.foliage");
    tracker.update("foliage", { pending: 2, done: 0 });
    expect(tracker.state.totalPending).toBe(2);

    unregister();
    expect(tracker.state.totalPending).toBe(0);
    tracker.dispose();
  });
});
