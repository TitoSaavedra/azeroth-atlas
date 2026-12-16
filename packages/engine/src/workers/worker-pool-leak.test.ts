import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../core/logger.js";
import {
  PRIORITY_BAND_BUILDINGS_MESH,
  PRIORITY_BAND_BUILDINGS_TEX,
  PRIORITY_BAND_CRITICAL,
  PRIORITY_BAND_DEM,
  PRIORITY_BAND_IMAGERY,
  PRIORITY_BAND_IMAGERY_OVERVIEW,
  schedulerPriority,
} from "../core/scheduler.js";
import type { DecodeOutcome, WorkerPool } from "../core/workers.js";
import { closeClosablePayload, createReusableImageDecoders, runDecodeJob, type JobDeps } from "./decode-jobs.js";
import {
  createWorkerPool,
  DECODE_MAX_CONCURRENT_PER_WORKER,
  MAX_DECODE_WORKERS,
  workerPoolSize,
  type WorkerLike,
} from "./pool.js";
import type { WorkerInbound, WorkerOutbound } from "./protocol.js";
import { createScheduler } from "./scheduler.js";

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

/** Fake worker test double capturing posted messages and exposing a reply helper. */
interface FakeWorker extends WorkerLike {
  /** Inbound messages posted to this worker. */
  readonly sent: WorkerInbound[];
  /** Whether `terminate()` was invoked. */
  terminated: boolean;
  /**
   * Simulates a message arriving from the worker.
   *
   * @param data - Outbound worker message.
   */
  reply(data: WorkerOutbound): void;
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
  };
  return worker;
}

/**
 * Creates a fake `ImageBitmap`-like object with a spy `close()` method.
 *
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @returns Fake bitmap handle and its `close` spy.
 */
function createFakeBitmap(
  width = 256,
  height = 256,
): {
  readonly bitmap: ImageBitmap;
  readonly close: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn();
  const bitmap = { width, height, close } as unknown as ImageBitmap;
  return { bitmap, close };
}

/**
 * Flushes microtask queues so promise continuations settle deterministically.
 *
 * @returns Promise resolving after multiple microtask turns.
 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("Scheduler priority bands and schedulerPriority helper", () => {
  it("orders bands strictly and clamps finite/non-finite local priorities into [0, 999_999]", () => {
    expect(PRIORITY_BAND_CRITICAL).toBe(0);
    expect(PRIORITY_BAND_IMAGERY_OVERVIEW).toBe(1_000_000);
    expect(PRIORITY_BAND_IMAGERY).toBe(2_000_000);
    expect(PRIORITY_BAND_DEM).toBe(3_000_000);
    expect(PRIORITY_BAND_BUILDINGS_MESH).toBe(4_000_000);
    expect(PRIORITY_BAND_BUILDINGS_TEX).toBe(5_000_000);

    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, 42)).toBe(2_000_042);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, 0)).toBe(2_000_000);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, -50)).toBe(2_000_000);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, 1_500_000)).toBe(2_999_999);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, Number.NaN)).toBe(2_999_999);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, Number.POSITIVE_INFINITY)).toBe(2_999_999);
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, Number.NEGATIVE_INFINITY)).toBe(2_999_999);

    // Worst-case imagery tile still sorts ahead of best-case DEM tile.
    expect(schedulerPriority(PRIORITY_BAND_IMAGERY, Number.POSITIVE_INFINITY)).toBeLessThan(
      schedulerPriority(PRIORITY_BAND_DEM, 0),
    );
    // Worst-case DEM tile still sorts ahead of best-case building mesh tile.
    expect(schedulerPriority(PRIORITY_BAND_DEM, 999_999)).toBeLessThan(
      schedulerPriority(PRIORITY_BAND_BUILDINGS_MESH, 0),
    );
  });
});

describe("ImageBitmap resize forwarding and closable payload cleanup", () => {
  it("forwards resizeWidth and resizeHeight with resizeQuality medium when both are positive integers", async () => {
    const decodeBitmap = vi.fn(() => Promise.resolve(createFakeBitmap(128, 128).bitmap));
    const images = createReusableImageDecoders({
      decodeBitmap,
      createCanvas: () => {
        throw new Error("canvas should not be created for bitmap decodes");
      },
    });

    const bytes = new ArrayBuffer(16);
    const deps: JobDeps = {
      fetchBytes: () => Promise.resolve(bytes),
      fetchContentAddressed: vi.fn(() => Promise.resolve(null)),
      sha256Hex: vi.fn(() => Promise.resolve("")),
      decoders: {
        parseKtx2Header: vi.fn(),
        decodeWti1: vi.fn(),
        decodeWmsh: vi.fn(),
        decodeWmb2: vi.fn(),
        parseIndexJson: vi.fn(),
        parseWwlk: vi.fn(),
        parseWalkIndex: vi.fn(),
      },
      images,
      transcoder: { transcode: vi.fn() },
      log: vi.fn(),
      now: () => 0,
    };

    await runDecodeJob(
      { kind: "webp", url: "/tiles/world/0/0/0.webp", version: 1, resizeWidth: 128, resizeHeight: 128 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );
    expect(decodeBitmap).toHaveBeenLastCalledWith(bytes, "image/webp", {
      resizeWidth: 128,
      resizeHeight: 128,
      resizeQuality: "medium",
    });

    // Absent, non-positive, or non-integer resize dimensions fall back to 2-arg decodeBitmap without options.
    await runDecodeJob(
      { kind: "webp", url: "/tiles/world/0/0/1.webp", version: 1 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );
    expect(decodeBitmap).toHaveBeenLastCalledWith(bytes, "image/webp");

    await runDecodeJob(
      { kind: "webp", url: "/tiles/world/0/0/2.webp", version: 1, resizeWidth: 0, resizeHeight: 128 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );
    expect(decodeBitmap).toHaveBeenLastCalledWith(bytes, "image/webp");

    await runDecodeJob(
      { kind: "webp", url: "/tiles/world/0/0/3.webp", version: 1, resizeWidth: 128.5, resizeHeight: 128 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );
    expect(decodeBitmap).toHaveBeenLastCalledWith(bytes, "image/webp");
  });

  it("closeClosablePayload safely closes bitmap-like objects and ignores non-closables and errors", () => {
    const { bitmap, close } = createFakeBitmap();
    closeClosablePayload(bitmap);
    expect(close).toHaveBeenCalledTimes(1);

    expect(() => {
      closeClosablePayload(null);
    }).not.toThrow();
    expect(() => {
      closeClosablePayload(undefined);
    }).not.toThrow();
    expect(() => {
      closeClosablePayload("plain-string");
    }).not.toThrow();
    expect(() => {
      closeClosablePayload({ close: "not-a-function" });
    }).not.toThrow();
    expect(() => {
      closeClosablePayload({
        close: () => {
          throw new Error("already closed");
        },
      });
    }).not.toThrow();
  });

  it("closes ImageBitmap payloads when a stale job or unknown job id arrives at WorkerPool", async () => {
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

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = pool.run({ kind: "webp", url: "/a.webp", version: 1 }, "bc7-rgba", c1.signal);
    const p2 = pool.run({ kind: "webp", url: "/b.webp", version: 1 }, "bc7-rgba", c2.signal);

    const w0 = workers[0] as FakeWorker;
    const msg1 = w0.sent[0] as Extract<WorkerInbound, { type: "decode" }>;
    const msg2 = w0.sent[1] as Extract<WorkerInbound, { type: "decode" }>;

    // Abort job 1 before the worker replies, then deliver an ok bitmap result for the stale job.
    c1.abort();
    const o1 = await p1;
    expect(o1.ok).toBe(false);

    const staleBmp = createFakeBitmap();
    w0.reply({ type: "result", id: msg1.id, ok: true, payload: staleBmp.bitmap, durationMs: 3 });
    expect(staleBmp.close).toHaveBeenCalledTimes(1);

    // Non-stale job 2 must NOT have its bitmap closed by the pool.
    const liveBmp = createFakeBitmap();
    w0.reply({ type: "result", id: msg2.id, ok: true, payload: liveBmp.bitmap, durationMs: 2 });
    const o2 = await p2;
    expect(o2.ok).toBe(true);
    expect(liveBmp.close).not.toHaveBeenCalled();

    // Unexpected result for unknown id must also close its bitmap payload.
    const orphanBmp = createFakeBitmap();
    w0.reply({ type: "result", id: 9999, ok: true, payload: orphanBmp.bitmap, durationMs: 1 });
    expect(orphanBmp.close).toHaveBeenCalledTimes(1);

    pool.dispose();
  });

  it("closes ImageBitmap payloads discarded by Scheduler on cancel, late abort, and dispose", async () => {
    const resolvers: ((outcome: DecodeOutcome) => void)[] = [];
    const pool: WorkerPool = {
      size: 1,
      get idle(): number {
        return 4;
      },
      run: () =>
        new Promise<DecodeOutcome>((resolve) => {
          resolvers.push(resolve);
        }),
      dispose: vi.fn(),
    };

    const scheduler = createScheduler({
      pool,
      target: () => "bc7-rgba",
      traceparent: () => undefined,
      wake: vi.fn(),
      logger: createTestLogger(),
    });

    const delivered: DecodeOutcome[] = [];
    const cCancelled = new AbortController();
    const cLateAbort = new AbortController();
    const cCompletedBeforeDispose = new AbortController();
    const cInFlightAtDispose = new AbortController();

    const makeReq = (id: string, signal: AbortSignal) => ({
      job: { kind: "webp" as const, url: `/tiles/${id}.webp`, version: 1 },
      priority: schedulerPriority(PRIORITY_BAND_IMAGERY, 10),
      signal,
      onResult: (outcome: DecodeOutcome) => {
        delivered.push(outcome);
      },
    });

    scheduler.request(makeReq("cancelled", cCancelled.signal));
    scheduler.request(makeReq("late-abort", cLateAbort.signal));
    scheduler.request(makeReq("completed-dispose", cCompletedBeforeDispose.signal));
    scheduler.request(makeReq("inflight-dispose", cInFlightAtDispose.signal));

    // 1. Cancelled while in-flight, then pool resolves ok with a bitmap -> closed immediately.
    cCancelled.abort();
    const cancelledBmp = createFakeBitmap();
    resolvers[0]?.({ ok: true, payload: cancelledBmp.bitmap, durationMs: 1 });
    await flushMicrotasks();
    expect(cancelledBmp.close).toHaveBeenCalledTimes(1);

    // 2. Completes into completed[], then signal aborts before drainCompletions() -> closed on drain.
    const lateAbortBmp = createFakeBitmap();
    resolvers[1]?.({ ok: true, payload: lateAbortBmp.bitmap, durationMs: 1 });
    await flushMicrotasks();
    cLateAbort.abort();
    expect(scheduler.drainCompletions()).toBe(0);
    expect(lateAbortBmp.close).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(0);

    // 3. Completes into completed[], then scheduler.dispose() runs -> closed on dispose.
    const queuedDisposeBmp = createFakeBitmap();
    resolvers[2]?.({ ok: true, payload: queuedDisposeBmp.bitmap, durationMs: 1 });
    await flushMicrotasks();
    expect(scheduler.hasCompletions).toBe(true);
    scheduler.dispose();
    expect(queuedDisposeBmp.close).toHaveBeenCalledTimes(1);
    expect(scheduler.hasCompletions).toBe(false);

    // 4. Resolves after scheduler.dispose() -> closed immediately.
    const afterDisposeBmp = createFakeBitmap();
    resolvers[3]?.({ ok: true, payload: afterDisposeBmp.bitmap, durationMs: 1 });
    await flushMicrotasks();
    expect(afterDisposeBmp.close).toHaveBeenCalledTimes(1);
  });

  it("closes ImageBitmap inside decode.worker.ts when cancel arrives while decode is in flight", async () => {
    vi.resetModules();
    const posted: WorkerOutbound[] = [];
    const fakeSelf: {
      onmessage: ((event: MessageEvent<WorkerInbound>) => void) | null;
      postMessage: (msg: WorkerOutbound, transfer: Transferable[]) => void;
    } = {
      onmessage: null,
      postMessage: (msg) => {
        posted.push(msg);
      },
    };

    const { bitmap, close } = createFakeBitmap(512, 512);
    let resolveBitmap: ((bmp: ImageBitmap) => void) | undefined;
    const savedSelf = (globalThis as Record<string, unknown>).self;
    const savedFetch = globalThis.fetch;
    const savedCreateImageBitmap = (globalThis as Record<string, unknown>).createImageBitmap;

    try {
      (globalThis as Record<string, unknown>).self = fakeSelf;
      globalThis.fetch = vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
        } as unknown as Response),
      );
      (globalThis as Record<string, unknown>).createImageBitmap = vi.fn(
        () =>
          new Promise<ImageBitmap>((resolve) => {
            resolveBitmap = resolve;
          }),
      );

      await import("./decode.worker.js");
      expect(fakeSelf.onmessage).not.toBeNull();

      fakeSelf.onmessage?.({
        data: {
          type: "decode",
          id: 7,
          protocol: 1,
          job: { kind: "webp", url: "/tiles/world/0/0/0.webp", version: 1 },
          target: "bc7-rgba",
          traceparent: undefined,
        },
      } as MessageEvent<WorkerInbound>);

      await flushMicrotasks();
      // Cancel arrives after fetch finished while createImageBitmap is still pending.
      fakeSelf.onmessage?.({
        data: { type: "cancel", id: 7 },
      } as MessageEvent<WorkerInbound>);

      // Bitmap resolves after abort -> worker must close it and post cancelled result.
      resolveBitmap?.(bitmap);
      await flushMicrotasks();

      expect(close).toHaveBeenCalledTimes(1);
      expect(posted).toContainEqual({
        type: "result",
        id: 7,
        ok: false,
        code: "cancelled",
        message: "cancelled",
      });
    } finally {
      if (savedSelf === undefined) {
        Reflect.deleteProperty(globalThis, "self");
      } else {
        (globalThis as Record<string, unknown>).self = savedSelf;
      }
      globalThis.fetch = savedFetch;
      if (savedCreateImageBitmap === undefined) {
        Reflect.deleteProperty(globalThis, "createImageBitmap");
      } else {
        (globalThis as Record<string, unknown>).createImageBitmap = savedCreateImageBitmap;
      }
    }
  });
});

describe("Worker pool size cap and per-worker concurrency bound", () => {
  it("preserves workerPoolSize formula while capping pool size to 8 and maxConcurrentPerWorker to 2", () => {
    // Formula itself remains untouched (32 -> 31, 24 -> 23).
    expect(workerPoolSize(32)).toBe(31);
    expect(workerPoolSize(24)).toBe(23);
    expect(MAX_DECODE_WORKERS).toBe(8);
    expect(DECODE_MAX_CONCURRENT_PER_WORKER).toBe(2);

    const spawnedWorkers: FakeWorker[] = [];
    const pool = createWorkerPool({
      size: Math.min(MAX_DECODE_WORKERS, workerPoolSize(32)),
      maxConcurrentPerWorker: DECODE_MAX_CONCURRENT_PER_WORKER,
      createWorker: () => {
        const w = createFakeWorker();
        spawnedWorkers.push(w);
        return w;
      },
      logger: createTestLogger(),
    });
    const scheduler = createScheduler({
      pool,
      target: () => "bc7-rgba",
      traceparent: () => undefined,
      wake: vi.fn(),
      logger: createTestLogger(),
    });

    expect(spawnedWorkers).toHaveLength(8);
    expect(pool.size).toBe(8);
    expect(pool.idle).toBe(16);

    for (let i = 0; i < 25; i += 1) {
      scheduler.request({
        job: { kind: "webp", url: `/tiles/${String(i)}.webp`, version: 1 },
        priority: schedulerPriority(PRIORITY_BAND_IMAGERY, i),
        signal: new AbortController().signal,
        onResult: () => undefined,
      });
    }

    expect(scheduler.inFlight).toBe(16);
    expect(scheduler.queued).toBe(9);
    expect(pool.idle).toBe(0);
    for (const worker of spawnedWorkers) {
      expect(worker.sent).toHaveLength(2);
    }

    scheduler.dispose();
    pool.dispose();
  });
});
