import { describe, expect, it, vi } from "vitest";
import { fetchWmbViaWorker } from "../src/map/asset-worker-pool";

describe("fetchWmbViaWorker", () => {
  it("falls back to main thread fetch and returns null on 404", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await fetchWmbViaWorker("/tiles/3d/missing.wmb");
      expect(res).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
