import { describe, expect, it, vi } from "vitest";
import type { CameraState } from "./core/camera.js";
import type { Logger } from "./core/logger.js";
import type { DecodeOutcome } from "./core/workers.js";
import { createCamera } from "./camera/index.js";
import {
  mat4FromBasisRows,
  mat4Multiply,
  mat4ReversedZPerspective,
  mat4ToFloat32,
  vec3,
  vec3Dot,
  vec3Sub,
} from "./camera/matrix.js";
import {
  computeCameraGeometry,
  eyeRelativeViewProjection,
  originRelativeViewProjection,
  projectionMatrix,
  viewRotation,
  worldFrustumPlanes,
} from "./camera/view.js";
import { createTilePlanner, planTiles } from "./tiles/planner.js";
import {
  DEFAULT_MAX_SELECTED_TILES,
  aabbIntersectsFrustum,
  distanceToBox,
  selectTiles,
  type SelectedTile,
  type TileSelectionInput,
} from "./tiles/quadtree.js";
import { childTileIds } from "./tiles/tile-id.js";
import { IMAGERY_TILE_PX, tileBoundsYards, tileSizeYards } from "./tiles/world-grid.js";
import {
  DEFAULT_DECODE_CANVAS_SIZE,
  createReusableImageDecoders,
  runDecodeJob,
  type DecodeCanvasContext2D,
  type DecodeCanvasLike,
  type JobDeps,
} from "./workers/decode-jobs.js";
import { DEFAULT_MAX_CONCURRENT_PER_WORKER, createWorkerPool, type WorkerLike } from "./workers/pool.js";
import type { WorkerInbound, WorkerOutbound } from "./workers/protocol.js";
import { createScheduler } from "./workers/scheduler.js";

/**
 * Reference uncached origin-relative view-projection computation for bit-for-bit verification.
 *
 * @param state - Camera state.
 * @param widthPx - Viewport width in pixels.
 * @param heightPx - Viewport height in pixels.
 * @param originX - Origin X in yards.
 * @param originY - Origin Y in yards.
 * @param originZ - Origin Z in yards.
 * @returns Column-major float64 view-projection matrix.
 */
function referenceOriginVP(
  state: CameraState,
  widthPx: number,
  heightPx: number,
  originX: number,
  originY: number,
  originZ: number,
): Float64Array {
  const geometry = computeCameraGeometry(state, { widthPx, heightPx });
  const view = mat4FromBasisRows(geometry.right, geometry.up, geometry.back);
  const offset = vec3Sub(vec3(originX, originY, originZ), geometry.eye);
  view[12] = vec3Dot(geometry.right, offset);
  view[13] = vec3Dot(geometry.up, offset);
  view[14] = vec3Dot(geometry.back, offset);
  const proj = mat4ReversedZPerspective(geometry.fovYRad, widthPx / heightPx, geometry.nearYards);
  return mat4Multiply(proj, view);
}

/**
 * Reference naive quadtree traversal using the original object-per-node algorithm for equivalence verification.
 *
 * @param input - Tile selection parameters.
 * @returns Reference tiles and traversal counters.
 */
function referenceSelectTiles(input: TileSelectionInput): {
  readonly tiles: SelectedTile[];
  readonly visitedNodes: number;
  readonly culledNodes: number;
  readonly truncated: boolean;
} {
  const heights = input.heightRangeYards ?? { min: 0, max: 0 };
  const maxTiles = input.maxSelectedTiles ?? DEFAULT_MAX_SELECTED_TILES;
  const root = { z: 0, x: 0, y: 0 };
  const stack = [{ id: root, dataId: root, u: 0, v: 0, scale: 1, overzoom: 0 }];
  const selected: SelectedTile[] = [];
  let visitedNodes = 0;
  let culledNodes = 0;
  let truncated = false;

  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }
    visitedNodes += 1;
    const bounds = tileBoundsYards(node.id.z, node.id.x, node.id.y);
    if (input.planes !== null && !aabbIntersectsFrustum(bounds, heights.min, heights.max, input.planes)) {
      culledNodes += 1;
      continue;
    }
    const distance = distanceToBox(input.eye, bounds, heights.min, heights.max);
    const texelYards = tileSizeYards(node.id.z) / IMAGERY_TILE_PX;
    const errorPx = (texelYards * input.focalPx) / Math.max(distance, Number.EPSILON);
    const canRefine = node.id.z < input.dataMaxZoom || node.overzoom < input.overzoomLevels;
    const wantsRefine = errorPx > input.errorThresholdPx && canRefine;

    if (wantsRefine && selected.length + stack.length + 4 <= maxTiles) {
      const kids = childTileIds(node.id);
      const childScale = node.scale / 2;
      for (let i = 0; i < kids.length; i++) {
        const id = kids[i] as (typeof kids)[number];
        if (id.z <= input.dataMaxZoom) {
          stack.push({ id, dataId: id, u: 0, v: 0, scale: 1, overzoom: 0 });
        } else {
          stack.push({
            id,
            dataId: node.dataId,
            u: node.u + (i % 2) * childScale,
            v: node.v + (i >> 1) * childScale,
            scale: childScale,
            overzoom: node.overzoom + 1,
          });
        }
      }
      continue;
    }
    if (wantsRefine) {
      truncated = true;
    }
    selected.push({
      id: node.id,
      dataId: node.dataId,
      uvOffset: [node.u, node.v],
      uvScale: node.scale,
      overzoom: node.overzoom,
      errorPx,
      distanceYards: distance,
    });
  }

  selected.sort((a, b) => b.errorPx - a.errorPx || a.distanceYards - b.distanceYards);
  return { tiles: selected, visitedNodes, culledNodes, truncated };
}

/**
 * Creates a silent logger spy for worker pool and scheduler tests.
 *
 * @returns Logger implementation with mockable log methods.
 */
function createTestLogger(): Logger {
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
    span: <T>(_name: string, _fields: Record<string, unknown>, fn: () => T): T => fn(),
    traceparent: () => undefined,
  };
  return logger;
}

/** Fake worker test double capturing posted messages and exposing helpers to reply or crash. */
interface FakeWorker extends WorkerLike {
  /** Inbound messages posted to this worker. */
  readonly sent: WorkerInbound[];
  /** Whether `terminate()` was invoked. */
  terminated: boolean;
  /**
   * Simulates a message coming back from the worker.
   *
   * @param data - Outbound worker payload.
   */
  reply(data: WorkerOutbound): void;
  /**
   * Simulates an uncaught worker crash.
   *
   * @param message - Error message.
   */
  crash(message: string): void;
}

/**
 * Builds a controllable {@link FakeWorker}.
 *
 * @returns A fake worker instance.
 */
function createFakeWorker(): FakeWorker {
  const sent: WorkerInbound[] = [];
  const worker: FakeWorker = {
    sent,
    terminated: false,
    onmessage: null,
    onerror: null,
    postMessage(message: WorkerInbound): void {
      sent.push(message);
    },
    terminate(): void {
      worker.terminated = true;
    },
    reply(data: WorkerOutbound): void {
      worker.onmessage?.({ data } as MessageEvent<WorkerOutbound>);
    },
    crash(message: string): void {
      worker.onerror?.({ message } as ErrorEvent);
    },
  };
  return worker;
}

describe("Camera geometry, projection and frustum caching", () => {
  const baseState: CameraState = {
    centerX: 34133.33,
    centerY: 28400.5,
    zoom: 6.25,
    bearingDeg: 27.5,
    pitchDeg: 48,
  };

  it("caches CameraGeometry and derived matrices/planes by scalar state and viewport values", () => {
    const g1 = computeCameraGeometry({ ...baseState }, { widthPx: 1600, heightPx: 900 });
    const g2 = computeCameraGeometry({ ...baseState }, { widthPx: 1600, heightPx: 900 });
    expect(g2).toBe(g1);

    expect(projectionMatrix(g1)).toBe(projectionMatrix(g2));
    expect(viewRotation(g1)).toBe(viewRotation(g2));
    expect(eyeRelativeViewProjection(g1)).toBe(eyeRelativeViewProjection(g2));
    expect(worldFrustumPlanes(g1)).toBe(worldFrustumPlanes(g2));

    const gDifferentZoom = computeCameraGeometry({ ...baseState, zoom: 6.5 }, { widthPx: 1600, heightPx: 900 });
    expect(gDifferentZoom).not.toBe(g1);
    const gDifferentViewport = computeCameraGeometry({ ...baseState }, { widthPx: 1920, heightPx: 1080 });
    expect(gDifferentViewport).not.toBe(g1);

    expect(() => computeCameraGeometry(baseState, { widthPx: 0, heightPx: 900 })).toThrow(RangeError);
  });

  it("produces bit-for-bit identical origin-relative matrices to direct multiplication", () => {
    const geometry = computeCameraGeometry(baseState, { widthPx: 1600, heightPx: 900 });
    const origins = [
      vec3(baseState.centerX, baseState.centerY, 0),
      vec3(12000, 45000, 0),
      vec3(geometry.eye.x, geometry.eye.y, geometry.eye.z),
    ];

    for (const origin of origins) {
      const actual = originRelativeViewProjection(geometry, origin);
      const expected = referenceOriginVP(baseState, 1600, 900, origin.x, origin.y, origin.z);
      expect(Array.from(actual)).toEqual(Array.from(expected));
      expect(Array.from(mat4ToFloat32(actual))).toEqual(Array.from(Float32Array.from(expected)));
    }
  });

  it("caches Camera.relativeMatrix across layer calls and invalidates on pose or viewport changes", () => {
    const camera = createCamera({
      viewport: { widthPx: 1600, heightPx: 900 },
      initial: baseState,
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });

    const m1 = camera.relativeMatrix(baseState.centerX, baseState.centerY);
    const m2 = camera.relativeMatrix(baseState.centerX, baseState.centerY);
    expect(m2).toBe(m1);

    const mOtherOrigin = camera.relativeMatrix(10000, 20000);
    expect(mOtherOrigin).not.toBe(m1);
    expect(camera.relativeMatrix(10000, 20000)).toBe(mOtherOrigin);

    const expectedOther = mat4ToFloat32(referenceOriginVP(camera.state, 1600, 900, 10000, 20000, 0));
    expect(Array.from(mOtherOrigin)).toEqual(Array.from(expectedOther));

    camera.setState({ zoom: camera.state.zoom + 0.5 });
    const mAfterZoom = camera.relativeMatrix(baseState.centerX, baseState.centerY);
    expect(mAfterZoom).not.toBe(m1);
    expect(Array.from(mAfterZoom)).toEqual(
      Array.from(mat4ToFloat32(referenceOriginVP(camera.state, 1600, 900, baseState.centerX, baseState.centerY, 0))),
    );

    camera.resize(1280, 720);
    const mAfterResize = camera.relativeMatrix(baseState.centerX, baseState.centerY);
    expect(mAfterResize).not.toBe(mAfterZoom);
    expect(Array.from(mAfterResize)).toEqual(
      Array.from(mat4ToFloat32(referenceOriginVP(camera.state, 1280, 720, baseState.centerX, baseState.centerY, 0))),
    );
  });
});

describe("Allocation-free quadtree traversal equivalence", () => {
  const cases: { readonly name: string; readonly state: CameraState; readonly options: TileSelectionInput }[] = [
    (() => {
      const state: CameraState = { centerX: 34133, centerY: 34133, zoom: 2.5, bearingDeg: 0, pitchDeg: 0 };
      const g = computeCameraGeometry(state, { widthPx: 1600, heightPx: 900 });
      return {
        name: "2D overview",
        state,
        options: {
          eye: g.eye,
          focalPx: g.focalPx,
          planes: worldFrustumPlanes(g),
          dataMaxZoom: 8,
          overzoomLevels: 2,
          errorThresholdPx: 1,
        },
      };
    })(),
    (() => {
      const state: CameraState = { centerX: 31000, centerY: 22500, zoom: 9.2, bearingDeg: 37, pitchDeg: 52 };
      const g = computeCameraGeometry(state, { widthPx: 1600, heightPx: 900 });
      return {
        name: "2.5D tilted deep overzoom with terrain height range",
        state,
        options: {
          eye: g.eye,
          focalPx: g.focalPx,
          planes: worldFrustumPlanes(g),
          heightRangeYards: { min: -500, max: 1500 },
          dataMaxZoom: 7,
          overzoomLevels: 2,
          errorThresholdPx: 1,
        },
      };
    })(),
    (() => {
      const state: CameraState = { centerX: 18000, centerY: 42000, zoom: 8, bearingDeg: -115, pitchDeg: 40 };
      const g = computeCameraGeometry(state, { widthPx: 1280, heightPx: 720 });
      return {
        name: "truncated selection",
        state,
        options: {
          eye: g.eye,
          focalPx: g.focalPx,
          planes: worldFrustumPlanes(g),
          dataMaxZoom: 8,
          overzoomLevels: 2,
          errorThresholdPx: 1,
          maxSelectedTiles: 16,
        },
      };
    })(),
  ];

  for (const testCase of cases) {
    it(`matches reference quadtree traversal identically for ${testCase.name}`, () => {
      const actual = selectTiles(testCase.options);
      const expected = referenceSelectTiles(testCase.options);
      expect(actual).toEqual(expected);
      expect(actual.tiles.length).toBeGreaterThan(0);
    });
  }

  it("matches planTiles and deduplicates coarsest-first in createTilePlanner", () => {
    const state: CameraState = { centerX: 31000, centerY: 22500, zoom: 9.4, bearingDeg: 15, pitchDeg: 30 };
    const viewport = { widthPx: 1600, heightPx: 900 };
    const selection = planTiles(state, viewport, { dataMaxZoom: 7, overzoomLevels: 2 });
    const planner = createTilePlanner({ dataMaxZoom: 7, overzoomLevels: 2 });
    const dataTiles = planner.select({
      camera: state,
      viewportWidth: viewport.widthPx,
      viewportHeight: viewport.heightPx,
    });

    const expectedKeys = new Set(
      selection.tiles.map((tile) => `${String(tile.dataId.z)}/${String(tile.dataId.x)}/${String(tile.dataId.y)}`),
    );
    expect(dataTiles.length).toBe(expectedKeys.size);
    for (let i = 1; i < dataTiles.length; i++) {
      const prev = dataTiles[i - 1] as (typeof dataTiles)[number];
      const curr = dataTiles[i] as (typeof dataTiles)[number];
      expect(
        prev.z < curr.z || (prev.z === curr.z && (prev.x < curr.x || (prev.x === curr.x && prev.y < curr.y))),
      ).toBe(true);
    }
  });

  it("still validates malformed inputs with RangeError", () => {
    expect(() =>
      selectTiles({
        eye: { x: Number.NaN, y: 0, z: 100 },
        focalPx: 500,
        planes: null,
        dataMaxZoom: 8,
        overzoomLevels: 2,
        errorThresholdPx: 1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      selectTiles({
        eye: { x: 0, y: 0, z: 100 },
        focalPx: 500,
        planes: new Float64Array(12),
        dataMaxZoom: 8,
        overzoomLevels: 2,
        errorThresholdPx: 1,
      }),
    ).toThrow(RangeError);
  });
});

describe("Worker canvas reuse, hot-path logging, bounded concurrency and O(1) scheduler counts", () => {
  it("reuses one persistent OffscreenCanvas(512,512) and resizes only when dimensions differ", async () => {
    let canvasCount = 0;
    const clearCalls: [number, number, number, number][] = [];
    const resizeLog: [number, number][] = [];
    let currentWidth = 0;
    let currentHeight = 0;

    const createCanvas = (width: number, height: number): DecodeCanvasLike => {
      canvasCount += 1;
      currentWidth = width;
      currentHeight = height;
      const ctx: DecodeCanvasContext2D = {
        clearRect(x, y, w, h) {
          clearCalls.push([x, y, w, h]);
        },
        drawImage: vi.fn(),
        getImageData(_sx, _sy, sw, sh) {
          const data = new Uint8ClampedArray(sw * sh * 4);
          data[0] = sw & 0xff;
          data[1] = sh & 0xff;
          return { data };
        },
      };
      return {
        get width() {
          return currentWidth;
        },
        set width(value: number) {
          currentWidth = value;
          resizeLog.push([currentWidth, currentHeight]);
        },
        get height() {
          return currentHeight;
        },
        set height(value: number) {
          currentHeight = value;
          resizeLog.push([currentWidth, currentHeight]);
        },
        getContext: () => ctx,
      };
    };

    const closedBitmaps: number[] = [];
    let nextDim: [number, number] = [512, 512];
    const decoders = createReusableImageDecoders({
      createCanvas,
      decodeBitmap: () => {
        const [w, h] = nextDim;
        return Promise.resolve({
          width: w,
          height: h,
          close: () => {
            closedBitmaps.push(w);
          },
        });
      },
    });

    const first = await decoders.decodeToRgba8(new ArrayBuffer(8), "image/png");
    const second = await decoders.decodeToRgba8(new ArrayBuffer(8), "image/png");
    nextDim = [256, 256];
    const third = await decoders.decodeToRgba8(new ArrayBuffer(8), "image/png");
    nextDim = [512, 512];
    const fourth = await decoders.decodeToRgba8(new ArrayBuffer(8), "image/png");

    expect(canvasCount).toBe(1);
    expect(DEFAULT_DECODE_CANVAS_SIZE).toBe(512);
    expect(first.width).toBe(512);
    expect(second.width).toBe(512);
    expect(third.width).toBe(256);
    expect(fourth.width).toBe(512);
    // 512->512 (no resize -> clear), 512->512 (no resize -> clear), 512->256 (resized), 256->512 (resized).
    expect(clearCalls).toEqual([
      [0, 0, 512, 512],
      [0, 0, 512, 512],
    ]);
    expect(resizeLog.length).toBeGreaterThanOrEqual(2);
    expect(closedBitmaps).toEqual([512, 512, 256, 512]);
  });

  it("omits per-tile decode.start and decode.end debug logs while keeping missing-asset logs", async () => {
    const log = vi.fn();
    const deps: JobDeps = {
      fetchBytes: vi.fn((url: string) => Promise.resolve(url.includes("missing") ? null : new ArrayBuffer(4))),
      fetchContentAddressed: vi.fn(() => Promise.resolve(null)),
      sha256Hex: vi.fn(() => Promise.resolve("")),
      decoders: {
        parseKtx2Header: vi.fn(),
        decodeWti1: vi.fn(),
        decodeWmsh: vi.fn(),
        decodeWmb2: vi.fn(),
        parseIndexJson: vi.fn(() => ({ ok: true })),
        parseWwlk: vi.fn(),
        parseWalkIndex: vi.fn(),
      },
      images: {
        decodeToBitmap: vi.fn(() => Promise.resolve({ width: 512, height: 512, close: vi.fn() })),
        decodeToRgba8: vi.fn(() => Promise.resolve({ width: 512, height: 512, data: new Uint8Array(4) })),
      },
      transcoder: { transcode: vi.fn() },
      log,
      now: () => 10,
    };

    const controller = new AbortController();
    await runDecodeJob(
      { kind: "webp", url: "/tiles/world/0/0/0.webp", version: 1 },
      "bc7-rgba",
      controller.signal,
      deps,
    );
    await runDecodeJob(
      { kind: "png-terrain", url: "/tiles/dem/0/0/0.png", version: 1 },
      "bc7-rgba",
      controller.signal,
      deps,
    );
    expect(log).not.toHaveBeenCalled();

    const missing = await runDecodeJob(
      { kind: "webp", url: "/tiles/world/missing.webp", version: 1 },
      "bc7-rgba",
      controller.signal,
      deps,
    );
    expect(missing).toBeNull();
    expect(log).toHaveBeenCalledWith("info", "decode.asset-missing", { kind: "webp" });
  });

  it("pipelines bounded concurrent fetches per worker least-loaded-first and handles out-of-order/cancel/crash", async () => {
    const workers: FakeWorker[] = [];
    const pool = createWorkerPool({
      size: 2,
      maxConcurrentPerWorker: 3,
      createWorker: () => {
        const w = createFakeWorker();
        workers.push(w);
        return w;
      },
      logger: createTestLogger(),
    });

    expect(DEFAULT_MAX_CONCURRENT_PER_WORKER).toBe(4);
    expect(pool.size).toBe(2);
    expect(pool.idle).toBe(6);

    const job = { kind: "webp" as const, url: "/tiles/world/0/0/0.webp", version: 1 };
    const controllers = Array.from({ length: 6 }, () => new AbortController());
    const promises = controllers.map((c) => pool.run(job, "bc7-rgba", c.signal));

    // Least-loaded distribution: 3 jobs on worker 0 and 3 jobs on worker 1.
    expect(workers[0]?.sent.length).toBe(3);
    expect(workers[1]?.sent.length).toBe(3);
    expect(pool.idle).toBe(0);

    // 7th concurrent job fails immediately because all bounded slots are full.
    const overflow = await pool.run(job, "bc7-rgba", new AbortController().signal);
    expect(overflow.ok).toBe(false);

    // Cancel job #1 on worker 0 (index 0) and complete job #2 on worker 0 out of order.
    const w0 = workers[0] as FakeWorker;
    const firstMsg = w0.sent[0] as Extract<WorkerInbound, { type: "decode" }>;
    const secondMsg = w0.sent[1] as Extract<WorkerInbound, { type: "decode" }>;
    controllers[0]?.abort();
    const cancelledOutcome = await (promises[0] as Promise<DecodeOutcome>);
    expect(cancelledOutcome.ok).toBe(false);
    expect(w0.sent.some((m) => m.type === "cancel" && m.id === firstMsg.id)).toBe(true);

    // Complete second job on worker 0 before the cancelled first job replies.
    w0.reply({ type: "result", id: secondMsg.id, ok: true, payload: "ok-second", durationMs: 2 });
    const secondOutcome = await (promises[2] as Promise<DecodeOutcome>);
    expect(secondOutcome).toEqual({ ok: true, payload: "ok-second", durationMs: 2 });
    expect(pool.idle).toBe(1);

    // Crash worker 1: all 3 in-flight jobs on worker 1 fail, capacity returns, replacement worker spawns.
    const w1 = workers[1] as FakeWorker;
    w1.crash("oom");
    expect(w1.terminated).toBe(true);
    expect(workers.length).toBe(3);
    const crashedOutcomes = await Promise.all([
      promises[1] as Promise<DecodeOutcome>,
      promises[3] as Promise<DecodeOutcome>,
      promises[5] as Promise<DecodeOutcome>,
    ]);
    expect(crashedOutcomes.every((o) => !o.ok)).toBe(true);
    expect(pool.idle).toBe(4);

    pool.dispose();
    expect(pool.idle).toBe(0);
  });

  it("tracks queued and inFlight counts in O(1) across dispatch, cancel, complete and dispose", async () => {
    const workers: FakeWorker[] = [];
    const pool = createWorkerPool({
      size: 1,
      maxConcurrentPerWorker: 2,
      createWorker: () => {
        const w = createFakeWorker();
        workers.push(w);
        return w;
      },
      logger: createTestLogger(),
    });
    const wake = vi.fn();
    const scheduler = createScheduler({
      pool,
      target: () => "bc7-rgba",
      traceparent: () => undefined,
      wake,
      logger: createTestLogger(),
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const c4 = new AbortController();
    const results: DecodeOutcome[] = [];
    const makeReq = (priority: number, signal: AbortSignal) => ({
      job: { kind: "webp" as const, url: `/tiles/${String(priority)}.webp`, version: 1 },
      priority,
      signal,
      onResult: (outcome: DecodeOutcome) => {
        results.push(outcome);
      },
    });

    scheduler.request(makeReq(1, c1.signal));
    scheduler.request(makeReq(2, c2.signal));
    scheduler.request(makeReq(3, c3.signal));
    scheduler.request(makeReq(4, c4.signal));

    expect(scheduler.inFlight).toBe(2);
    expect(scheduler.queued).toBe(2);

    // Cancel a queued request.
    c4.abort();
    expect(scheduler.queued).toBe(1);
    expect(scheduler.inFlight).toBe(2);

    // Cancel an in-flight request.
    c1.abort();
    expect(scheduler.inFlight).toBe(1);

    // Finish both dispatched jobs on worker 0 so queued c3 pumps into flight.
    const w0 = workers[0] as FakeWorker;
    const msg1 = w0.sent[0] as Extract<WorkerInbound, { type: "decode" }>;
    const msg2 = w0.sent[1] as Extract<WorkerInbound, { type: "decode" }>;
    w0.reply({ type: "result", id: msg1.id, ok: false, code: "cancelled", message: "cancelled" });
    w0.reply({ type: "result", id: msg2.id, ok: true, payload: "tile-2", durationMs: 1 });
    // Flush the pool -> .then -> .catch -> .finally(pump) promise chain.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(scheduler.queued).toBe(0);
    expect(scheduler.inFlight).toBe(1);
    expect(scheduler.hasCompletions).toBe(true);
    expect(scheduler.drainCompletions()).toBe(1);
    expect(results).toEqual([{ ok: true, payload: "tile-2", durationMs: 1 }]);

    // Dispose clears remaining in-flight counts cleanly.
    scheduler.dispose();
    expect(scheduler.queued).toBe(0);
    expect(scheduler.inFlight).toBe(0);
    pool.dispose();
  });
});
