import { parseWmbHeader, type WmbBatch } from "./buildings-format";

interface WorkerRequest {
  readonly id: number;
  readonly url: string;
}

interface WorkerSuccess {
  readonly id: number;
  readonly ok: true;
  readonly byteLength: number;
  readonly version: number;
  readonly vertexCount: number;
  readonly batches: readonly WmbBatch[];
  readonly vertexData: ArrayBuffer;
}

interface WorkerMiss {
  readonly id: number;
  readonly ok: false;
  readonly status: number;
  readonly error?: string;
}

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
  const { id, url } = event.data;
  void (async () => {
    try {
      const response = await fetch(url);
      if (response.status === 204 || response.status === 404 || !response.ok) {
        const miss: WorkerMiss = { id, ok: false, status: response.status };
        self.postMessage(miss);
        return;
      }
      const buffer = await response.arrayBuffer();
      const parsed = parseWmbHeader(buffer);
      const copy = parsed.vertexData.slice();
      const msg: WorkerSuccess = {
        id,
        ok: true,
        byteLength: buffer.byteLength,
        version: parsed.version,
        vertexCount: parsed.vertexCount,
        batches: parsed.batches,
        vertexData: copy.buffer,
      };
      self.postMessage(msg, { transfer: [copy.buffer] });
    } catch (err: unknown) {
      const miss: WorkerMiss = {
        id,
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(miss);
    }
  })();
});
