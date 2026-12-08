/**
 * ES module Web Worker that transcodes UASTC KTX2 atlas pages off the main thread.
 *
 * Loads and caches the Basis Universal WASM transcoder once per worker, receives `{ id, buffer, target, maxLevels }`
 * messages, and posts `{ id, result }` back while transferring every mip level's underlying `ArrayBuffer`
 * zero-copy.
 */

import { log } from "../log";
import {
  loadBasisTranscoder,
  transcodeKtx2Array,
  type BasisModule,
  type Ktx2WorkerRequest,
  type Ktx2WorkerResponse,
} from "./ktx2";

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<Ktx2WorkerRequest>) => void) | null;
  postMessage(message: Ktx2WorkerResponse, transfer?: Transferable[]): void;
}

const workerSelf = globalThis as unknown as WorkerScopeLike;

/**
 * Format an unknown thrown value into a safe diagnostic string.
 *
 * @param error - Thrown value.
 * @returns Human-readable error message.
 */
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Handle an incoming transcode request from the main thread.
 *
 * @param event - Worker message containing `{ id, buffer, target }`.
 */
workerSelf.onmessage = async (event: MessageEvent<Ktx2WorkerRequest>): Promise<void> => {
  const { id, buffer, target, maxLevels } = event.data;
  let module: BasisModule;
  try {
    module = await loadBasisTranscoder();
  } catch (error: unknown) {
    log.error("ktx2 worker failed to load Basis transcoder", { err: error });
    const response: Ktx2WorkerResponse = {
      id,
      error: formatError(error),
      fatal: true,
      buffer,
    };
    workerSelf.postMessage(response, [buffer]);
    return;
  }

  try {
    const result = transcodeKtx2Array(buffer, module, target, maxLevels);
    const transferables: ArrayBuffer[] = [];
    const seen = new Set<ArrayBuffer>();
    for (const level of result.levels) {
      if (level.data.buffer instanceof ArrayBuffer && !seen.has(level.data.buffer)) {
        seen.add(level.data.buffer);
        transferables.push(level.data.buffer);
      }
    }
    const response: Ktx2WorkerResponse = { id, result };
    workerSelf.postMessage(response, transferables);
  } catch (error: unknown) {
    log.warn("ktx2 worker transcode failed", { id, err: error });
    const response: Ktx2WorkerResponse = {
      id,
      error: formatError(error),
    };
    workerSelf.postMessage(response);
  }
};
