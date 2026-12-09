import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AnnotationRecord,
  AnnotationReplyRow,
  AnnotationsRepository,
  AnnotationStatus,
  CreateAnnotationRecordInput,
  ListAnnotationsFilter,
  UpdateAnnotationRecordInput,
} from "../src/db/annotations.repository.js";
import {
  AnnotationNotFoundError,
  AnnotationValidationError,
  createAnnotationsService,
  MAX_SNAPSHOT_BYTES,
  PNG_MAGIC_BYTES,
} from "../src/services/annotations.service.js";

const VALID_PNG = Buffer.concat([PNG_MAGIC_BYTES, Buffer.from("fake-png-idat-payload")]);

/**
 * Builds a valid annotation create payload with optional field overrides.
 *
 * @param overrides - Fields to merge over the default payload.
 * @returns Sample annotation payload.
 */
function createSamplePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    toolType: "rect",
    kind: "visual",
    body: "Coastline foam looks clipped along the bay edge.",
    geometry: {
      lngLat: {
        type: "Polygon",
        coordinates: [
          [
            [26.25, 31.12],
            [27.5, 31.12],
            [27.5, 30.25],
            [26.25, 30.25],
            [26.25, 31.12],
          ],
        ],
      },
      world: {
        type: "Polygon",
        coordinates: [
          [
            [73.33, 52.94],
            [73.78, 52.94],
            [73.78, 53.25],
            [73.33, 53.25],
            [73.33, 52.94],
          ],
        ],
      },
    },
    bbox: {
      lngLat: [26.25, 30.25, 27.5, 31.12],
      world: [73.33, 52.94, 73.78, 53.25],
    },
    underneath: {
      maps: [{ id: 0, internalName: "azeroth", adts: ["32_48", "33_48"] }],
      chunks: [{ mapId: 0, adt: "32_48", cx: 5, cy: 14 }],
      z8Tiles: ["8/146/105"],
    },
    camera: {
      center: [26.875, 30.685],
      zoom: 6.4,
      bearing: 0,
      pitch: 0,
      mode: "2d",
    },
    layers: {
      waterAnimation: true,
      gridOverlay: true,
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
 * Creates an in-memory annotations repository and exposes its backing map for assertions.
 *
 * @returns In-memory repository and its record map.
 */
function createInMemoryRepo(): {
  repo: AnnotationsRepository;
  records: Map<string, AnnotationRecord>;
} {
  const records = new Map<string, AnnotationRecord>();
  let nextId = 1;
  let nextReplyId = 1;
  let tick = 1_764_840_000_000;

  const nextDate = (): Date => {
    tick += 1000;
    return new Date(tick);
  };

  const repo: AnnotationsRepository = {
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

  return { repo, records };
}

describe("annotations service", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "wowmap-ann-svc-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates an annotation without a snapshot and maps all DTO fields cleanly", async () => {
    const { repo } = createInMemoryRepo();
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    const created = await service.createAnnotation(createSamplePayload());

    expect(created).toMatchObject({
      id: "1",
      toolType: "rect",
      kind: "visual",
      status: "open",
      body: "Coastline foam looks clipped along the bay edge.",
      bbox: {
        lngLat: [26.25, 30.25, 27.5, 31.12],
        world: [73.33, 52.94, 73.78, 53.25],
      },
      snapshotUrl: null,
      replies: [],
    });
    expect(Date.parse(created.createdAt)).not.toBeNaN();
    expect(Date.parse(created.updatedAt)).not.toBeNaN();
  });

  it("writes a PNG snapshot atomically, reads it back, and deletes it on annotation delete", async () => {
    const { repo } = createInMemoryRepo();
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    const created = await service.createAnnotation(createSamplePayload(), VALID_PNG);
    expect(created.snapshotUrl).toBe("/api/annotations/1/snapshot.png");

    const diskPath = path.join(tempDir, "1.png");
    await expect(stat(diskPath)).resolves.toBeDefined();
    await expect(service.readSnapshot("1")).resolves.toEqual(VALID_PNG);

    await service.deleteAnnotation("1");
    await expect(stat(diskPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(service.getAnnotation("1")).rejects.toThrow(AnnotationNotFoundError);
  });

  it("rejects non-PNG magic bytes and oversized snapshots", async () => {
    const { repo, records } = createInMemoryRepo();
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    await expect(service.createAnnotation(createSamplePayload(), Buffer.from("not-a-png"))).rejects.toThrow(
      AnnotationValidationError,
    );

    const oversized = Buffer.concat([PNG_MAGIC_BYTES, Buffer.alloc(MAX_SNAPSHOT_BYTES)]);
    await expect(service.createAnnotation(createSamplePayload(), oversized)).rejects.toThrow(AnnotationValidationError);
    expect(records.size).toBe(0);
  });

  it("rolls back created DB row when snapshot update fails", async () => {
    const { repo, records } = createInMemoryRepo();
    repo.updateSnapshotFilename = () => Promise.reject(new Error("simulated DB error"));
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    await expect(service.createAnnotation(createSamplePayload(), VALID_PNG)).rejects.toThrow("simulated DB error");
    expect(records.size).toBe(0);
    await expect(stat(path.join(tempDir, "1.png"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("logs a warning when deleting an annotation whose snapshot file is missing on disk", async () => {
    const { repo } = createInMemoryRepo();
    const logger = pino({ level: "silent" });
    const warnSpy = vi.spyOn(logger, "warn");
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger,
    });

    await service.createAnnotation(createSamplePayload(), VALID_PNG);
    await rm(path.join(tempDir, "1.png"));

    await expect(service.deleteAnnotation("1")).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it("validates toolType/geometry mismatches, invalid IDs, and list filters", async () => {
    const { repo } = createInMemoryRepo();
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    await expect(service.createAnnotation(createSamplePayload({ toolType: "pin" }))).rejects.toThrow(
      AnnotationValidationError,
    );

    await expect(service.getAnnotation("0")).rejects.toThrow(AnnotationValidationError);
    await expect(service.getAnnotation("abc")).rejects.toThrow(AnnotationValidationError);
    await expect(service.listAnnotations({ status: "pending" })).rejects.toThrow(AnnotationValidationError);
    await expect(service.listAnnotations({ mapId: "1.5" })).rejects.toThrow(AnnotationValidationError);
  });

  it("supports partial updates, status updates, and replies with updatedAt bumps", async () => {
    const { repo } = createInMemoryRepo();
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger: pino({ level: "silent" }),
    });

    const created = await service.createAnnotation(createSamplePayload());
    const patched = await service.updateAnnotation(created.id, { body: "Updated description", kind: null });
    expect(patched.body).toBe("Updated description");
    expect(patched.kind).toBeNull();
    expect(patched.updatedAt > created.updatedAt).toBe(true);

    const reply = await service.createReply(created.id, { author: "agent", body: "done in abc1234" });
    expect(reply).toMatchObject({
      id: "1",
      annotationId: created.id,
      author: "agent",
      body: "done in abc1234",
    });

    const resolved = await service.updateStatus(created.id, { status: "resolved" });
    expect(resolved.status).toBe("resolved");
    expect(resolved.replies).toHaveLength(1);
  });

  it("serves null from readSnapshot when file is missing on disk even if snapshot_filename is set", async () => {
    const { repo } = createInMemoryRepo();
    const logger = pino({ level: "silent" });
    const warnSpy = vi.spyOn(logger, "warn");
    const service = createAnnotationsService({
      repository: repo,
      annotationsDir: tempDir,
      logger,
    });

    const created = await service.createAnnotation(createSamplePayload(), VALID_PNG);
    await rm(path.join(tempDir, `${created.id}.png`));

    await expect(service.readSnapshot(created.id)).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();

    // Also verify non-PNG file written out-of-band is still readable if present
    await writeFile(path.join(tempDir, `${created.id}.png`), VALID_PNG);
    await expect(service.readSnapshot(created.id)).resolves.toEqual(VALID_PNG);
  });
});
