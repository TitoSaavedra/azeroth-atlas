<script lang="ts">
  import { onMount, untrack, type Component } from "svelte";
  import type { MapsResponse } from "@wowmap/api-client";
  import { fetchMaps } from "$lib/api";
  import { errorCode } from "$lib/engine-bridge";
  import type { BridgeEvent, EngineBridge } from "$lib/engine-bridge";
  import { Toaster, toast } from "$lib/components/ui/sonner/index.js";
  import * as Tooltip from "$lib/components/ui/tooltip/index.js";
  import FpsBadge from "$lib/components/FpsBadge.svelte";
  import LoadingPill from "$lib/components/LoadingPill.svelte";
  import MapControls from "$lib/components/MapControls.svelte";
  import NoDataScreen from "$lib/components/NoDataScreen.svelte";
  import TopBar from "$lib/components/TopBar.svelte";
  import UnsupportedScreen from "$lib/components/UnsupportedScreen.svelte";
  import type { OptionsPanelProps } from "$lib/components/options-panel-props";
  import { i18n, t } from "$lib/i18n/i18n.svelte";
  import { log } from "$lib/log";
  import { CONTINENT_FLIGHT_MS, motionDurationMs, TILT_PITCH_DEG, watchSystemReducedMotion } from "$lib/motion";
  import { MapUiState } from "$lib/state/map-state.svelte";
  import { hideSplash } from "$lib/splash";
  import {
    CONTINENT_FIT_PADDING_PX,
    cameraForRect,
    continentRectYards,
    orderedViewKeys,
    worldRectYards,
    WORLD_FIT_PADDING_PX,
    ZOOM_RANGE,
    type CameraGoal,
    type ContinentRegion,
    type RectYards,
    type ViewKey,
  } from "$lib/world-view";

  let { bridge }: { bridge: EngineBridge } = $props();

  /** What the maps request resolved to. */
  type LoadState =
    | { readonly kind: "loading" }
    | { readonly kind: "error" }
    | { readonly kind: "empty" }
    | {
        readonly kind: "ready";
        /** The world footprint in yards. */
        readonly world: RectYards;
        /** The continents with a placement on the grid. */
        readonly regions: readonly ContinentRegion[];
        /** Import time in milliseconds, used as the asset version. */
        readonly version: number;
      };

  /**
   * Turn the API answer into the load state.
   *
   * @param response - The body of `GET /api/maps`.
   * @returns `empty` when nothing was imported yet, otherwise `ready` with the world and its continents.
   */
  function toLoadState(response: MapsResponse): LoadState {
    if (response.world.importedAt === null || response.maps.length === 0) {
      return { kind: "empty" };
    }
    const regions = response.maps.flatMap((map): ContinentRegion[] => {
      const rect = continentRectYards(map);
      return rect ? [{ id: map.id, rect }] : [];
    });
    const version = Date.parse(response.world.importedAt);
    return {
      kind: "ready",
      world: worldRectYards(response.world.sizeAdt),
      regions,
      version: Number.isNaN(version) ? 0 : version,
    };
  }

  const ui = new MapUiState();
  let load = $state<LoadState>({ kind: "loading" });
  let canvas = $state<HTMLCanvasElement | undefined>(undefined);
  let optionsOpen = $state(false);
  let OptionsPanel = $state<Component<OptionsPanelProps> | null>(null);
  let attachStarted = false;

  const unsupported = $derived(ui.engineErrorCode === "webgpu-unavailable");
  const views = $derived(load.kind === "ready" ? orderedViewKeys(load.regions) : ([] as ViewKey[]));

  /**
   * Camera goal for a view, fitted to the canvas size.
   *
   * @param key - `"world"` or a map id.
   * @returns The goal, or `null` when the maps or the canvas are not ready, or the map has no placement.
   */
  function goalFor(key: ViewKey): CameraGoal | null {
    if (load.kind !== "ready" || !canvas) {
      return null;
    }
    const viewport = { width: canvas.clientWidth, height: canvas.clientHeight };
    if (key === "world") {
      return cameraForRect(load.world, viewport, WORLD_FIT_PADDING_PX, load.world.x1);
    }
    const region = load.regions.find((candidate) => candidate.id === key);
    return region ? cameraForRect(region.rect, viewport, CONTINENT_FIT_PADDING_PX, load.world.x1) : null;
  }

  /**
   * Fly the camera to a view. Instant under reduced motion.
   *
   * @param key - The view the person picked.
   */
  function selectView(key: ViewKey): void {
    ui.view = key;
    const goal = goalFor(key);
    if (!goal) {
      log.warn("view has no camera goal", { view: key });
      return;
    }
    void bridge.flyTo({ centre: goal.centre, zoom: goal.zoom }, ui.reducedMotion ? 0 : CONTINENT_FLIGHT_MS);
  }

  /**
   * Zoom one level in or out, clamped to the camera range. Instant under reduced motion.
   *
   * @param delta - `1` to zoom in, `-1` to zoom out.
   */
  function zoomBy(delta: number): void {
    const camera = bridge.getCamera();
    if (!camera) {
      return;
    }
    const zoom = Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, camera.zoom + delta));
    void bridge.flyTo({ zoom }, motionDurationMs("base", ui.reducedMotion));
  }

  /** Turn the camera back to north. */
  function resetNorth(): void {
    void bridge.flyTo({ bearingDeg: 0 }, motionDurationMs("base", ui.reducedMotion));
  }

  /**
   * Load the Options panel on first open, then open it (spec L3).
   */
  async function openOptions(): Promise<void> {
    optionsOpen = true;
    if (OptionsPanel) {
      return;
    }
    try {
      const module = await import("$lib/components/OptionsPanel.svelte");
      OptionsPanel = module.default;
    } catch (error) {
      log.error("could not load the options panel", { err: error });
      optionsOpen = false;
      toast.error(t("engine.error.generic"));
    }
  }

  /**
   * Copy a bridge event into the UI and show the toasts that go with it.
   *
   * @param event - The event from the bridge.
   */
  function onBridgeEvent(event: BridgeEvent): void {
    ui.apply(event);
    switch (event.type) {
      case "device-lost":
        toast.error(t("engine.error.deviceLost"));
        return;
      case "device-restored":
        toast.success(t("engine.error.deviceRestored"));
        return;
      case "error":
        // Without WebGPU the unsupported screen replaces the map, so no toast is needed.
        if (event.code !== "webgpu-unavailable") {
          toast.error(t("engine.error.generic"));
        }
        return;
      default:
        return;
    }
  }

  onMount(() => {
    const controller = new AbortController();
    const unsubscribe = bridge.on(onBridgeEvent);
    const stopMotion = watchSystemReducedMotion((reduced) => {
      ui.systemReducedMotion = reduced;
    });
    bridge.device.catch((error: unknown) => {
      ui.markFailed(errorCode(error));
    });
    fetchMaps(controller.signal)
      .then((response) => {
        load = toLoadState(response);
        log.info("maps loaded", { kind: load.kind });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        log.error("could not load the maps", { err: error });
        load = { kind: "error" };
        toast.error(t("toast.error.maps"));
      });
    return () => {
      controller.abort();
      unsubscribe();
      stopMotion();
      bridge.dispose();
    };
  });

  // Attach the engine once the map canvas exists and the maps are known. The device request started at boot.
  $effect(() => {
    if (load.kind !== "ready" || !canvas || attachStarted || unsupported) {
      return;
    }
    attachStarted = true;
    const version = load.version;
    const reduced = untrack(() => ui.reducedMotion);
    const initialVisibility = untrack(() => ({
      grid: ui.options.grid,
      loadingChunks: ui.options.loadingChunks,
    }));
    bridge
      .attach(canvas, { baseUrl: "", version }, reduced, initialVisibility)
      .then(() => {
        const goal = goalFor(untrack(() => ui.view));
        if (goal) {
          bridge.setCamera({ centre: goal.centre, zoom: goal.zoom });
        }
      })
      .catch(() => {
        // The bridge has already logged the failure and emitted an error event.
      });
  });

  // Pointer drag (left: pan, right: rotate and tilt) and wheel zoom on the map canvas.
  $effect(() => {
    const element = canvas;
    if (!element || ui.enginePhase !== "ready") {
      return;
    }
    let activePointerId: number | null = null;
    let dragMode: "pan" | "orbit" = "pan";
    let lastX = 0;
    let lastY = 0;

    /**
     * Start tracking a pointer drag on the map canvas.
     *
     * @param event - Pointer down event.
     */
    function onPointerDown(event: PointerEvent): void {
      if (event.button !== 0 && event.button !== 2) {
        return;
      }
      activePointerId = event.pointerId;
      dragMode = event.button === 2 ? "orbit" : "pan";
      lastX = event.clientX;
      lastY = event.clientY;
      element?.setPointerCapture(event.pointerId);
    }

    /**
     * Translate pointer movement into camera pan or rotate/tilt intents.
     *
     * @param event - Pointer move event.
     */
    function onPointerMove(event: PointerEvent): void {
      if (event.pointerId !== activePointerId) {
        return;
      }
      const dxCss = event.clientX - lastX;
      const dyCss = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      if (dragMode === "pan") {
        const dpr = window.devicePixelRatio || 1;
        bridge.sendIntent({ kind: "pan", dxPx: dxCss * dpr, dyPx: dyCss * dpr });
      } else {
        if (dxCss !== 0) {
          bridge.sendIntent({ kind: "rotate", deltaDeg: dxCss * 0.35 });
        }
        if (dyCss !== 0) {
          bridge.sendIntent({ kind: "tilt", deltaDeg: -dyCss * 0.25 });
        }
      }
    }

    /**
     * Stop tracking the active pointer drag.
     *
     * @param event - Pointer up or cancel event.
     */
    function onPointerEnd(event: PointerEvent): void {
      if (event.pointerId !== activePointerId) {
        return;
      }
      activePointerId = null;
      if (element?.hasPointerCapture(event.pointerId)) {
        element.releasePointerCapture(event.pointerId);
      }
    }

    /**
     * Translate wheel scroll into a cursor-anchored camera zoom intent.
     *
     * @param event - Wheel event.
     */
    function onWheel(event: WheelEvent): void {
      event.preventDefault();
      if (!element) {
        return;
      }
      const rect = element.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const anchorPxX = (event.clientX - rect.left) * dpr;
      const anchorPxY = (event.clientY - rect.top) * dpr;
      const clampedDelta = Math.max(-300, Math.min(300, event.deltaY));
      const factor = Math.pow(2, -clampedDelta / 300);
      bridge.sendIntent({ kind: "zoom", factor, anchorPxX, anchorPxY });
    }

    /**
     * Suppress the browser context menu so right-drag can rotate and tilt.
     *
     * @param event - Context menu event.
     */
    function onContextMenu(event: MouseEvent): void {
      event.preventDefault();
    }

    element.addEventListener("pointerdown", onPointerDown);
    element.addEventListener("pointermove", onPointerMove);
    element.addEventListener("pointerup", onPointerEnd);
    element.addEventListener("pointercancel", onPointerEnd);
    element.addEventListener("wheel", onWheel, { passive: false });
    element.addEventListener("contextmenu", onContextMenu);
    return () => {
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerup", onPointerEnd);
      element.removeEventListener("pointercancel", onPointerEnd);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("contextmenu", onContextMenu);
    };
  });

  // 2.5D toggle: animate the pitch between 0 and 52 degrees once the engine runs.
  $effect(() => {
    const tilted = ui.tilted;
    if (ui.enginePhase !== "ready") {
      return;
    }
    bridge.tiltTo(
      tilted ? TILT_PITCH_DEG : 0,
      motionDurationMs(
        "slow",
        untrack(() => ui.reducedMotion),
      ),
    );
  });

  // Layer toggles (spec U8). The engine ignores ids of layers it does not have yet.
  $effect(() => {
    if (ui.enginePhase !== "ready") {
      return;
    }
    const options = ui.options;
    bridge.setLayerVisible("buildings", options.buildings);
    bridge.setLayerVisible("foliage", options.trees);
    bridge.setLayerVisible("grid", options.grid);
    bridge.setLayerVisible("loading-chunks", options.loadingChunks);
  });

  // Reduced motion reaches the engine clock (spec A2).
  $effect(() => {
    if (ui.enginePhase === "ready") {
      bridge.setReducedMotion(ui.reducedMotion);
    }
  });

  // The user override is also a data attribute, read by the CSS motion tokens (app.css).
  $effect(() => {
    const override = ui.options.reducedMotion;
    const root = document.documentElement;
    if (override === null) {
      delete root.dataset.motion;
    } else {
      root.dataset.motion = override ? "reduce" : "full";
    }
  });

  $effect(() => {
    document.documentElement.lang = i18n.locale;
    document.title = t("app.title");
  });

  // The CSS splash stays until the shell has a verdict: a map that runs, a message, or no WebGPU.
  $effect(() => {
    const settled = load.kind !== "loading" && (load.kind !== "ready" || ui.enginePhase !== "starting");
    if (settled) {
      hideSplash();
    }
  });
</script>

<Tooltip.Provider delayDuration={300}>
  <div class="flex h-full flex-col">
    {#if unsupported}
      <main class="flex min-h-0 flex-1 flex-col">
        <UnsupportedScreen />
      </main>
    {:else}
      <TopBar
        {views}
        selected={ui.view}
        loading={load.kind === "loading"}
        bind:tilted={ui.tilted}
        onSelect={selectView}
        onOpenOptions={openOptions}
      />

      <main class="relative flex min-h-0 flex-1 flex-col">
        {#if load.kind === "loading"}
          <div class="m-auto text-muted-foreground" role="status">{t("status.loading")}</div>
        {:else if load.kind === "error"}
          <div class="m-auto max-w-md p-6 text-center text-destructive" role="alert">{t("status.error")}</div>
        {:else if load.kind === "empty"}
          <NoDataScreen />
        {:else}
          <canvas bind:this={canvas} class="absolute inset-0 block size-full" aria-label={t("map.canvas.aria")}
          ></canvas>
          {#if ui.options.fps}
            <FpsBadge fps={ui.stats?.fps ?? null} />
          {/if}
          <LoadingPill visible={ui.loading} />
          <MapControls
            bearingDeg={ui.camera?.bearingDeg ?? 0}
            onZoomIn={() => zoomBy(1)}
            onZoomOut={() => zoomBy(-1)}
            onResetNorth={resetNorth}
          />
        {/if}
      </main>

      {#if OptionsPanel}
        <OptionsPanel {ui} open={optionsOpen} onOpenChange={(value: boolean) => (optionsOpen = value)} />
      {/if}
    {/if}
    <Toaster />
  </div>
</Tooltip.Provider>
