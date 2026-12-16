/**
 * Decode worker entry point. Built as a module worker by `compose.ts`. It answers every decode request exactly once, so
 * the main thread always frees the slot. Logs are sent back as messages; the worker has no telemetry SDK of its own.
 */
import { parseBuildingsIndex, parseFoliageIndex, parseJsonText } from "../formats/index-json.js";
import { parseKtx2Header } from "../formats/ktx2.js";
import { parseWwlk } from "../formats/wwlk.js";
import { parseWalkIndex } from "../tiles/walk-index.js";
import { parseWmb2 } from "../formats/wmb2.js";
import { parseWmsh } from "../formats/wmsh.js";
import { parseWti1 } from "../formats/wti1.js";
import { redactText } from "../log/redact.js";
import { createBasisTranscoder, loadBasisModule } from "./basis.js";
import {
  closeClosablePayload,
  createReusableImageDecoders,
  fetchContentAddressedWith,
  runDecodeJob,
  type DecodeCanvasLike,
  type ImageDecoders,
  type JobDeps,
} from "./decode-jobs.js";
import {
  PROTOCOL_VERSION,
  collectTransferables,
  type DecodeRequestMessage,
  type WorkerInbound,
  type WorkerOutbound,
} from "./protocol.js";

/** The part of the worker global scope this file uses. Declared here so the DOM and worker libraries never mix. */
interface WorkerScope {
  /**
   * Sends a message to the main thread.
   *
   * @param message - The message.
   * @param transfer - Objects to transfer.
   */
  postMessage(message: WorkerOutbound, transfer: Transferable[]): void;
  /** Receives messages from the main thread. */
  onmessage: ((event: MessageEvent<WorkerInbound>) => void) | null;
}

/** Worker global scope. */
const scope = self as unknown as WorkerScope;

/** Abort controllers of the jobs in progress, by job id. */
const controllers = new Map<number, AbortController>();

/** Basis transcoder, loaded on the first KTX2 job. */
const transcoder = createBasisTranscoder(loadBasisModule);

/** Image decoding through `createImageBitmap` and a persistent per-worker `OffscreenCanvas`. */
const images: ImageDecoders = createReusableImageDecoders({
  decodeBitmap(bytes: ArrayBuffer, mime: string, options?: ImageBitmapOptions): Promise<ImageBitmap> {
    const blob = new Blob([bytes], { type: mime });
    return options === undefined ? createImageBitmap(blob) : createImageBitmap(blob, options);
  },
  createCanvas(width: number, height: number): DecodeCanvasLike {
    return new OffscreenCanvas(width, height);
  },
});

/**
 * Fetches an asset. The request carries no trace context (design section 20.9).
 *
 * @param url - Versioned URL.
 * @param signal - Aborts the fetch.
 * @returns The bytes, or `null` for 204 (asset missing).
 * @throws {Error} When the server answers with an error status.
 */
async function fetchBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
  const response = await fetch(url, { signal });
  if (response.status === 204) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`asset request failed with status ${String(response.status)}`);
  }
  return response.arrayBuffer();
}

/**
 * Fetches a content-addressed asset (no version query) with the worker's `fetch`.
 *
 * @param url - URL.
 * @param signal - Aborts the fetch.
 * @returns The bytes, or `null` for 204 or 404.
 * @throws {Error} When the server answers with another error status.
 */
function fetchContentAddressed(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
  return fetchContentAddressedWith((input, init) => fetch(input, init), url, signal);
}

/**
 * SHA-256 of bytes with Web Crypto.
 *
 * @param bytes - The bytes.
 * @returns 64 lowercase hex characters.
 */
async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Sends a log record to the main thread.
 *
 * @param level - Severity.
 * @param event - Event name.
 * @param fields - Flat fields.
 */
function log(level: "debug" | "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void {
  scope.postMessage({ type: "log", level, event, fields }, []);
}

/**
 * Reads the KTX2 header and returns the sizes the transcoder needs. Layer and level counts of zero (a single layer or a
 * single level) are reported as one.
 *
 * @param bytes - The KTX2 file.
 * @returns Width, height, layer count and level count.
 * @throws When the header is invalid, as `parseKtx2Header` does.
 */
function ktx2Header(bytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly levels: number;
  readonly vkFormat: number;
  readonly supercompression: "none" | "basislz" | "zstd" | "zlib";
  readonly levelIndex: readonly {
    readonly byteOffset: number;
    readonly byteLength: number;
    readonly uncompressedByteLength: number;
  }[];
} {
  const info = parseKtx2Header(bytes);
  return {
    width: info.pixelWidth,
    height: info.pixelHeight,
    layers: Math.max(1, info.layerCount),
    levels: Math.max(1, info.levelCount),
    vkFormat: info.vkFormat,
    supercompression: info.supercompression,
    levelIndex: info.levels,
  };
}

/** Dependencies of every job in this worker. */
const deps: JobDeps = {
  fetchBytes,
  fetchContentAddressed,
  sha256Hex,
  decoders: {
    parseWwlk,
    parseWalkIndex: (text, mapId) => parseWalkIndex(parseJsonText("walk index.json", text), mapId),
    parseKtx2Header: ktx2Header,
    decodeWti1: (bytes) => parseWti1(bytes),
    decodeWmsh: (bytes) => parseWmsh(bytes),
    decodeWmb2: (bytes) => parseWmb2(bytes),
    parseIndexJson: (index, text) => {
      const json = parseJsonText("index.json", text);
      switch (index) {
        case "foliage-index":
          return parseFoliageIndex(json);
        case "buildings-index":
          return parseBuildingsIndex(json);
        case "raw":
          return json;
      }
    },
  },
  images,
  transcoder,
  log,
  now: () => performance.now(),
};

/**
 * Runs one decode request and posts exactly one result.
 *
 * @param message - The request.
 */
async function handleDecode(message: DecodeRequestMessage): Promise<void> {
  if (message.protocol !== PROTOCOL_VERSION) {
    scope.postMessage(
      { type: "result", id: message.id, ok: false, code: "failed", message: "protocol version mismatch" },
      [],
    );
    return;
  }

  const controller = new AbortController();
  controllers.set(message.id, controller);
  const startedMs = performance.now();
  try {
    const payload = await runDecodeJob(message.job, message.target, controller.signal, deps);
    if (controller.signal.aborted) {
      closeClosablePayload(payload);
      scope.postMessage({ type: "result", id: message.id, ok: false, code: "cancelled", message: "cancelled" }, []);
      return;
    }
    scope.postMessage(
      { type: "result", id: message.id, ok: true, payload, durationMs: performance.now() - startedMs },
      collectTransferables(payload),
    );
  } catch (error: unknown) {
    const text = redactText(error instanceof Error ? error.message : String(error));
    if (controller.signal.aborted) {
      scope.postMessage({ type: "result", id: message.id, ok: false, code: "cancelled", message: "cancelled" }, []);
      return;
    }
    log("error", "decode.failed", { kind: message.job.kind, message: text });
    scope.postMessage({ type: "result", id: message.id, ok: false, code: "failed", message: text }, []);
  } finally {
    controllers.delete(message.id);
  }
}

scope.onmessage = (event: MessageEvent<WorkerInbound>): void => {
  const message = event.data;
  if (message.type === "cancel") {
    controllers.get(message.id)?.abort();
    return;
  }
  void handleDecode(message);
};
