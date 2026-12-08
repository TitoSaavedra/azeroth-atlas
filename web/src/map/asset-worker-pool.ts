import { parseWmbHeader, type ParsedWmb, type WmbBatch } from "./buildings-format";

/** Result of fetching and parsing a `WMB2` file. */
export interface WmbFetchResult {
  readonly parsed: ParsedWmb;
  readonly byteLength: number;
}

interface WorkerResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly byteLength?: number;
  readonly version?: number;
  readonly vertexCount?: number;
  readonly batches?: readonly WmbBatch[];
  readonly vertexData?: ArrayBuffer;
}

interface PendingJob {
  readonly resolve: (value: WmbFetchResult | null) => void;
  readonly reject: (reason?: unknown) => void;
}

const POOL_SIZE = 2;
let workers: Worker[] | null = null;
let workerInitFailed = false;
let nextId = 1;
let rr = 0;
const pending = new Map<number, PendingJob>();

function getPool(): Worker[] | null {
  if (workerInitFailed || typeof Worker === "undefined") {
    return null;
  }
  if (workers !== null) {
    return workers;
  }
  try {
    const created: Worker[] = [];
    for (let i = 0; i < POOL_SIZE; i += 1) {
      const w = new Worker(new URL("./asset-worker.ts", import.meta.url), { type: "module" });
      w.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const job = pending.get(msg.id);
        if (!job) {
          return;
        }
        pending.delete(msg.id);
        if (!msg.ok || !msg.vertexData || msg.vertexCount === undefined || !msg.batches) {
          job.resolve(null);
          return;
        }
        job.resolve({
          byteLength: msg.byteLength ?? msg.vertexData.byteLength,
          parsed: {
            version: msg.version ?? 2,
            vertexCount: msg.vertexCount,
            batches: [...msg.batches],
            vertexData: new Uint8Array(msg.vertexData),
          },
        });
      });
      created.push(w);
    }
    workers = created;
    return workers;
  } catch {
    workerInitFailed = true;
    return null;
  }
}

/**
 * Fetch and parse a `WMB2` mesh in a background Web Worker when available,
 * falling back to the main thread in non-worker environments (e.g. Vitest).
 *
 * @param url - URL of the `.wmb` asset.
 * @param signal - Optional abort signal.
 * @returns Parsed `WMB2` mesh and byte length, or `null` on 204/404/error.
 */
export async function fetchWmbViaWorker(
  url: string,
  signal?: AbortSignal,
): Promise<WmbFetchResult | null> {
  if (signal?.aborted) {
    return null;
  }
  const pool = getPool();
  if (pool === null || pool.length === 0) {
    const response = await fetch(url, { signal });
    if (response.status === 204 || response.status === 404 || !response.ok) {
      return null;
    }
    const buffer = await response.arrayBuffer();
    return {
      parsed: parseWmbHeader(buffer),
      byteLength: buffer.byteLength,
    };
  }

  const worker = pool[rr % pool.length]!;
  rr += 1;
  const id = nextId;
  nextId += 1;

  return new Promise<WmbFetchResult | null>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, url });
  });
}
