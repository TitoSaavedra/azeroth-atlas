import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  AnnotationRecord,
  AnnotationReplyRow,
  AnnotationsRepository,
  AnnotationStatus,
  CreateAnnotationRecordInput,
  ListAnnotationsFilter,
  UpdateAnnotationRecordInput,
} from "../src/db/annotations.repository.js";
import { createApp } from "../src/http/app.js";
import {
  type AnnotationDto,
  type AnnotationReplyDto,
  createAnnotationsService,
  PNG_MAGIC_BYTES,
} from "../src/services/annotations.service.js";
import type { HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";

const VALID_PNG = Buffer.concat([PNG_MAGIC_BYTES, Buffer.from("png-route-test-bytes")]);

/**
 * Builds a valid annotation create payload with optional field overrides.
 *
 * @param overrides - Fields to merge over the default payload.
 * @returns Sample annotation payload.
 */
function createSamplePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    toolType: "pin",
    kind: "bug",
    body: "Missing shoreline transition near Westfall.",
    geometry: {
      lngLat: { type: "Point", coordinates: [26.25, 31.12] },
      world: { type: "Point", coordinates: [73.33, 52.94] },
    },
    bbox: {
      lngLat: [26.25, 31.12, 26.25, 31.12],
      world: [73.33, 52.94, 73.33, 52.94],
    },
    underneath: {
      maps: [{ id: 0, internalName: "azeroth", adts: ["32_48"] }],
      chunks: [{ mapId: 0, adt: "32_48", cx: 5, cy: 14 }],
      z8Tiles: ["8/146/105"],
    },
    camera: {
      center: [26.25, 31.12],
      zoom: 6.4,
      bearing: 0,
      pitch: 0,
      mode: "2d",
    },
    layers: {
      waterAnimation: true,
      gridOverlay: false,
      language: "en",
    },
    build: {
      gitCommit: "abc1234",
      gitBranch: "main",
      worldImportedAtMs: 1764840000000,
      maps: [{ id: 0, internalName: "azeroth", build: "1.15.7.60000", importedAtMs: 1764840000000 }],
    },
    client: {
      userAgent: "Vitest",
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
    },
    ...overrides,
  };
}

/**
 * Creates an in-memory annotations repository for route tests.
 *
 * @returns In-memory repository implementation.
 */
function createInMemoryRepo(): AnnotationsRepository {
  const records = new Map<string, AnnotationRecord>();
  let nextId = 1;
  let nextReplyId = 1;
  let tick = 1_764_840_000_000;

  const nextDate = (): Date => {
    tick += 1000;
    return new Date(tick);
  };

  return {
    listAnnotations(filter: ListAnnotationsFilter): Promise<AnnotationRecord[]> {
      const results = [...records.values()]
        .filter((row) => {
          if (filter.status !== "all" && row.status !== filter.status) {
            return false;
          }
          if (filter.kind !== undefined && row.kind !== filter.kind) {
            return false;
          }
          if (filter.mapId !== undefined && !row.context.underneath.maps.some((m) => m.id === filter.mapId)) {
            return false;
          }
          return true;
        })
        .sort((a, b) => Number(b.id) - Number(a.id))
        .map((row) => ({ ...row, replies: [...row.replies] }));
      return Promise.resolve(results);
    },

    getAnnotationById(id: string): Promise<AnnotationRecord | null> {
      const row = records.get(id);
      return Promise.resolve(row ? { ...row, replies: [...row.replies] } : null);
    },

    createAnnotation(input: CreateAnnotationRecordInput): Promise<AnnotationRecord> {
      const id = String(nextId++);
      const now = nextDate();
      const record: AnnotationRecord = {
        id,
        tool_type: input.toolType,
        kind: input.kind,
        status: input.status,
        body: input.body,
        geom_lng_lat: input.geomLngLat,
        geometry_world: input.geometryWorld,
        context: input.context,
        snapshot_filename: input.snapshotFilename,
        created_at: now,
        updated_at: now,
        replies: [],
      };
      records.set(id, record);
      return Promise.resolve({ ...record, replies: [] });
    },

    updateSnapshotFilename(id: string, snapshotFilename: string | null): Promise<AnnotationRecord | null> {
      const row = records.get(id);
      if (!row) {
        return Promise.resolve(null);
      }
      row.snapshot_filename = snapshotFilename;
      return Promise.resolve({ ...row, replies: [...row.replies] });
    },

    updateAnnotation(id: string, patch: UpdateAnnotationRecordInput): Promise<AnnotationRecord | null> {
      const row = records.get(id);
      if (!row) {
        return Promise.resolve(null);
      }
      if (patch.body !== undefined) {
        row.body = patch.body;
      }
      if (patch.kind !== undefined) {
        row.kind = patch.kind;
      }
      if (patch.status !== undefined) {
        row.status = patch.status;
      }
      if (patch.geomLngLat !== undefined) {
        row.geom_lng_lat = patch.geomLngLat;
      }
      if (patch.geometryWorld !== undefined) {
        row.geometry_world = patch.geometryWorld;
      }
      row.updated_at = nextDate();
      return Promise.resolve({ ...row, replies: [...row.replies] });
    },

    updateAnnotationStatus(id: string, status: AnnotationStatus): Promise<AnnotationRecord | null> {
      const row = records.get(id);
      if (!row) {
        return Promise.resolve(null);
      }
      row.status = status;
      row.updated_at = nextDate();
      return Promise.resolve({ ...row, replies: [...row.replies] });
    },

    createReply(annotationId: string, author: string, body: string): Promise<AnnotationReplyRow | null> {
      const row = records.get(annotationId);
      if (!row) {
        return Promise.resolve(null);
      }
      const now = nextDate();
      row.updated_at = now;
      const reply: AnnotationReplyRow = {
        id: String(nextReplyId++),
        annotation_id: annotationId,
        author,
        body,
        created_at: now,
      };
      row.replies.push(reply);
      return Promise.resolve({ ...reply });
    },

    deleteAnnotation(id: string) {
      const row = records.get(id);
      if (!row) {
        return Promise.resolve(null);
      }
      records.delete(id);
      return Promise.resolve({ id, snapshotFilename: row.snapshot_filename });
    },
  };
}

describe("annotations HTTP routes", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "wowmap-ann-http-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  /**
   * Builds a Hono app instance wired to an in-memory annotations repository.
   *
   * @returns Configured Hono test app.
   */
  function buildTestApp() {
    const logger = pino({ level: "silent" });
    const annotations = createAnnotationsService({
      repository: createInMemoryRepo(),
      annotationsDir: tempDir,
      logger,
    });
    const health: HealthService = {
      check: () =>
        Promise.resolve({
          status: "ok",
          db: "ok",
          router: "ok",
          routeData: { status: "ok", dbGeneration: null, routerGeneration: null },
        }),
    };
    const maps: MapsService = {
      listMaps: () =>
        Promise.resolve({
          world: { sizeAdt: 128, minZoom: 0, maxZoom: 8, tileSize: 512, importedAt: null },
          maps: [],
        }),
    };
    return createApp({ logger, health, maps, annotations });
  }

  it("creates, fetches, and serves multipart PNG snapshots", async () => {
    const app = buildTestApp();
    const form = new FormData();
    form.set("data", JSON.stringify(createSamplePayload()));
    form.set("snapshot", new File([VALID_PNG], "snapshot.png", { type: "image/png" }));

    const createRes = await app.request("/api/annotations", { method: "POST", body: form });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as AnnotationDto;
    expect(created.id).toBe("1");
    expect(created.snapshotUrl).toBe("/api/annotations/1/snapshot.png");

    const pngRes = await app.request("/api/annotations/1/snapshot.png");
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("cache-control")).toBe("private, max-age=0, must-revalidate");
    expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(VALID_PNG);

    const getRes = await app.request("/api/annotations/1");
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(created);
  });

  it("creates JSON annotations without a snapshot and returns 404 on snapshot.png", async () => {
    const app = buildTestApp();
    const res = await app.request("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createSamplePayload()),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as AnnotationDto;
    expect(created.snapshotUrl).toBeNull();

    const snapRes = await app.request("/api/annotations/1/snapshot.png");
    expect(snapRes.status).toBe(404);
  });

  it("rejects invalid magic bytes in multipart upload and invalid JSON payloads with 400", async () => {
    const app = buildTestApp();

    const badForm = new FormData();
    badForm.set("data", JSON.stringify(createSamplePayload()));
    badForm.set("snapshot", new File([Buffer.from("NOT_PNG")], "fake.png", { type: "image/png" }));
    const badPngRes = await app.request("/api/annotations", { method: "POST", body: badForm });
    expect(badPngRes.status).toBe(400);

    const badJsonRes = await app.request("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    expect(badJsonRes.status).toBe(400);

    const badBodyRes = await app.request("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createSamplePayload({ body: "   " })),
    });
    expect(badBodyRes.status).toBe(400);
  });

  it("filters list queries by status (default open), kind, and mapId", async () => {
    const app = buildTestApp();

    await app.request("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(createSamplePayload({ kind: "bug" })),
    });
    await app.request("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        createSamplePayload({
          kind: "idea",
          status: "resolved",
          underneath: {
            maps: [{ id: 1, internalName: "kalimdor", adts: ["10_20"] }],
            chunks: [],
            z8Tiles: ["8/50/60"],
          },
        }),
      ),
    });

    const openRes = await app.request("/api/annotations");
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as { annotations: AnnotationDto[] };
    expect(openJson.annotations.map((a) => a.id)).toEqual(["1"]);

    const allRes = await app.request("/api/annotations?status=all");
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as { annotations: AnnotationDto[] };
    expect(allJson.annotations.map((a) => a.id)).toEqual(["2", "1"]);

    const filteredRes = await app.request("/api/annotations?status=resolved&kind=idea&mapId=1");
    expect(filteredRes.status).toBe(200);
    const filteredJson = (await filteredRes.json()) as { annotations: AnnotationDto[] };
    expect(filteredJson.annotations.map((a) => a.id)).toEqual(["2"]);

    const invalidQueryRes = await app.request("/api/annotations?status=invalid");
    expect(invalidQueryRes.status).toBe(400);
  });

  it("handles PATCH, PATCH /status, POST /replies, DELETE, and 400/404 errors", async () => {
    const app = buildTestApp();

    const form = new FormData();
    form.set("data", JSON.stringify(createSamplePayload()));
    form.set("snapshot", new File([VALID_PNG], "snap.png", { type: "image/png" }));
    await app.request("/api/annotations", { method: "POST", body: form });

    const patchRes = await app.request("/api/annotations/1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "Edited body", kind: "question" }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as AnnotationDto;
    expect(patched.body).toBe("Edited body");
    expect(patched.kind).toBe("question");

    const replyRes = await app.request("/api/annotations/1/replies", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ author: "agent", body: "done in abc1234" }),
    });
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as AnnotationReplyDto;
    expect(reply).toMatchObject({ id: "1", annotationId: "1", author: "agent", body: "done in abc1234" });

    const statusRes = await app.request("/api/annotations/1/status", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "resolved" }),
    });
    expect(statusRes.status).toBe(200);
    const resolved = (await statusRes.json()) as AnnotationDto;
    expect(resolved.status).toBe("resolved");
    expect(resolved.replies).toHaveLength(1);

    const invalidIdRes = await app.request("/api/annotations/not-a-number");
    expect(invalidIdRes.status).toBe(400);

    const missingRes = await app.request("/api/annotations/999");
    expect(missingRes.status).toBe(404);

    const deleteRes = await app.request("/api/annotations/1", { method: "DELETE" });
    expect(deleteRes.status).toBe(204);
    await expect(stat(path.join(tempDir, "1.png"))).rejects.toMatchObject({ code: "ENOENT" });

    const deleteMissingRes = await app.request("/api/annotations/1", { method: "DELETE" });
    expect(deleteMissingRes.status).toBe(404);
  });
});
