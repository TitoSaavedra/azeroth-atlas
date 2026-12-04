import {
  addAnnotationReply,
  createAnnotation,
  deleteAnnotation,
  listAnnotations,
  updateAnnotation,
  updateAnnotationStatus,
  type AnnotationDto,
  type AnnotationReplyDto,
  type AnnotationStatusFilter,
  type UpdateAnnotationInput,
} from "../api/annotations";
import type { MapDto } from "../api/types";
import type { MessageKey } from "../i18n/i18n.svelte";
import { log } from "../log";
import {
  buildAnnotationContext,
  type AnnotationCamera,
  type AnnotationLayers,
  type CreateAnnotationPayload,
} from "../map/annotation-context";
import {
  buildAnnotationGeometry,
  type AnnotationKind,
  type AnnotationStatus,
  type AnnotationToolType,
} from "../map/annotation-geometry";
import type { LngLat } from "../map/world-geometry";

/**
 * Unsaved annotation shape captured from the map overlay pending body/kind submission.
 */
export interface AnnotationDraft {
  readonly toolType: AnnotationToolType;
  readonly lngLatPoints: LngLat[];
}

/**
 * Parameters required to persist the current {@link AnnotationDraft}.
 */
export interface SaveAnnotationDraftInput {
  readonly body: string;
  readonly kind: AnnotationKind | null;
  readonly camera: AnnotationCamera;
  readonly maps: readonly MapDto[];
  readonly worldImportedAtMs: number | null;
  readonly sizeAdt: number;
  readonly layers: AnnotationLayers;
  readonly snapshotBlob: Blob | null;
}

/**
 * Reactive Svelte 5 state store for review annotations, active drawing tools, drafts, selection, and API mutations.
 */
export class AnnotationsState {
  items = $state<AnnotationDto[]>([]);
  filter = $state<AnnotationStatusFilter>("open");
  visible = $state(true);
  activeTool = $state<AnnotationToolType | null>(null);
  draft = $state<AnnotationDraft | null>(null);
  selectedId = $state<string | null>(null);
  loading = $state(false);
  saving = $state(false);
  error = $state<MessageKey | null>(null);
  hasLoaded = $state(false);

  /**
   * Currently selected annotation DTO resolved from `items`, or `null` when nothing is selected.
   */
  readonly selected = $derived.by((): AnnotationDto | null => {
    if (!this.selectedId) {
      return null;
    }
    return this.items.find((item) => item.id === this.selectedId) ?? null;
  });

  #loadController: AbortController | null = null;

  /**
   * Load annotations matching the active status filter from the API.
   */
  async load(): Promise<void> {
    this.#loadController?.abort();
    const controller = new AbortController();
    this.#loadController = controller;
    this.loading = true;
    this.error = null;

    try {
      const result = await listAnnotations({ status: this.filter }, controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      this.items = result;
      this.hasLoaded = true;
      if (this.selectedId && !result.some((item) => item.id === this.selectedId)) {
        this.selectedId = null;
      }
      log.debug("annotations loaded", { filter: this.filter, count: result.length });
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return;
      }
      log.error("failed to load annotations", { filter: this.filter, err: error });
      this.error = "annotations.error.load";
    } finally {
      if (this.#loadController === controller) {
        this.loading = false;
      }
    }
  }

  /**
   * Trigger {@link load} once if annotations have not been loaded yet.
   */
  ensureLoaded(): void {
    if (!this.hasLoaded && !this.loading) {
      void this.load();
    }
  }

  /**
   * Change the status filter (`"open"`, `"resolved"`, or `"all"`) and reload matching annotations.
   *
   * @param filter - Target status filter.
   */
  async setFilter(filter: AnnotationStatusFilter): Promise<void> {
    if (this.filter === filter && this.hasLoaded) {
      return;
    }
    this.filter = filter;
    await this.load();
  }

  /**
   * Toggle visibility of saved annotations on the map overlay (inside grid mode).
   *
   * @param visible - True to display saved annotations; false to hide them temporarily.
   */
  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  /**
   * Activate or deactivate an annotation drawing tool.
   *
   * @param tool - Tool type to activate, or `null` to return to pan/inspect mode.
   */
  setActiveTool(tool: AnnotationToolType | null): void {
    this.activeTool = tool;
    if (tool !== null) {
      this.draft = null;
      this.selectedId = null;
      this.error = null;
    }
  }

  /**
   * Enter draft creation mode after the user finishes drawing a shape on the map.
   *
   * @param toolType - Drawn tool type.
   * @param lngLatPoints - Captured `[lng, lat]` coordinates.
   */
  startDraft(toolType: AnnotationToolType, lngLatPoints: LngLat[]): void {
    this.activeTool = null;
    this.selectedId = null;
    this.error = null;
    this.draft = { toolType, lngLatPoints };
  }

  /**
   * Cancel any active drawing tool and discard the unsaved draft.
   */
  cancelDraft(): void {
    this.activeTool = null;
    this.draft = null;
    this.error = null;
  }

  /**
   * Select an annotation by ID for inspection, or pass `null` to close the detail drawer.
   *
   * @param id - Annotation ID, or `null`.
   */
  select(id: string | null): void {
    this.selectedId = id;
    if (id !== null) {
      this.activeTool = null;
      this.draft = null;
      this.error = null;
    }
  }

  /**
   * Cancel active tools/drafts and close any open selection when leaving grid mode.
   */
  resetInteraction(): void {
    this.activeTool = null;
    this.draft = null;
    this.selectedId = null;
    this.error = null;
  }

  /**
   * Persist the current draft annotation with computed geometry/context and optional PNG snapshot.
   *
   * @param input - Form body/kind and captured map/camera/layer/snapshot context.
   * @returns The created {@link AnnotationDto}, or `null` if validation or the API call fails.
   */
  async saveDraft(input: SaveAnnotationDraftInput): Promise<AnnotationDto | null> {
    const currentDraft = this.draft;
    const trimmedBody = input.body.trim();
    if (!currentDraft || trimmedBody.length === 0) {
      return null;
    }

    this.saving = true;
    this.error = null;

    try {
      const built = buildAnnotationGeometry(currentDraft.toolType, currentDraft.lngLatPoints, input.sizeAdt);
      const context = buildAnnotationContext({
        toolType: currentDraft.toolType,
        bboxWorld: built.bbox.world,
        sizeAdt: input.sizeAdt,
        worldImportedAtMs: input.worldImportedAtMs,
        maps: input.maps,
        camera: input.camera,
        layers: input.layers,
      });

      const payload: CreateAnnotationPayload = {
        toolType: currentDraft.toolType,
        kind: input.kind,
        body: trimmedBody,
        geometry: built.geometry,
        bbox: built.bbox,
        underneath: context.underneath,
        camera: context.camera,
        layers: context.layers,
        build: context.build,
        client: context.client,
      };

      const created = await createAnnotation(payload, input.snapshotBlob);
      this.draft = null;
      this.visible = true;

      if (this.filter === "resolved") {
        this.filter = "open";
        await this.load();
      } else {
        this.items = [created, ...this.items];
      }

      log.info("annotation created", { id: created.id, toolType: created.toolType, kind: created.kind });
      return created;
    } catch (error: unknown) {
      log.error("failed to save annotation draft", { err: error });
      this.error = "annotations.error.save";
      return null;
    } finally {
      this.saving = false;
    }
  }

  /**
   * Patch fields (`body`, `kind`, `status`, etc.) on the currently selected annotation.
   *
   * @param patch - Subset of fields to update.
   * @returns The updated {@link AnnotationDto}, or `null` if none is selected or the request fails.
   */
  async updateSelected(patch: UpdateAnnotationInput): Promise<AnnotationDto | null> {
    const current = this.selected;
    if (!current) {
      return null;
    }

    this.saving = true;
    this.error = null;

    try {
      const updated = await updateAnnotation(current.id, patch);
      this.#replaceItem(updated);
      log.info("annotation updated", { id: updated.id });
      return updated;
    } catch (error: unknown) {
      log.error("failed to update annotation", { id: current.id, err: error });
      this.error = "annotations.error.update";
      return null;
    } finally {
      this.saving = false;
    }
  }

  /**
   * Toggle the currently selected annotation's status between `"open"` and `"resolved"`.
   *
   * @returns The updated {@link AnnotationDto}, or `null` if none is selected or the request fails.
   */
  async toggleSelectedStatus(): Promise<AnnotationDto | null> {
    const current = this.selected;
    if (!current) {
      return null;
    }

    const nextStatus: AnnotationStatus = current.status === "open" ? "resolved" : "open";
    this.saving = true;
    this.error = null;

    try {
      const updated = await updateAnnotationStatus(current.id, nextStatus);
      if (this.filter !== "all" && updated.status !== this.filter) {
        this.items = this.items.filter((item) => item.id !== updated.id);
        this.selectedId = null;
      } else {
        this.#replaceItem(updated);
      }
      log.info("annotation status changed", { id: updated.id, status: updated.status });
      return updated;
    } catch (error: unknown) {
      log.error("failed to toggle annotation status", { id: current.id, nextStatus, err: error });
      this.error = "annotations.error.status";
      return null;
    } finally {
      this.saving = false;
    }
  }

  /**
   * Post a reply from `"owner"` to the currently selected annotation.
   *
   * @param body - Reply text content.
   * @returns The created {@link AnnotationReplyDto}, or `null` if empty, nothing selected, or request fails.
   */
  async replyToSelected(body: string): Promise<AnnotationReplyDto | null> {
    const current = this.selected;
    const trimmed = body.trim();
    if (!current || trimmed.length === 0) {
      return null;
    }

    this.saving = true;
    this.error = null;

    try {
      const reply = await addAnnotationReply(current.id, "owner", trimmed);
      const updated: AnnotationDto = {
        ...current,
        replies: [...current.replies, reply],
        updatedAt: reply.createdAt,
      };
      this.#replaceItem(updated);
      log.info("annotation reply added", { annotationId: current.id, replyId: reply.id });
      return reply;
    } catch (error: unknown) {
      log.error("failed to add annotation reply", { annotationId: current.id, err: error });
      this.error = "annotations.error.reply";
      return null;
    } finally {
      this.saving = false;
    }
  }

  /**
   * Delete the currently selected annotation and remove it from local state.
   *
   * @returns True if deletion succeeded, false otherwise.
   */
  async deleteSelected(): Promise<boolean> {
    const current = this.selected;
    if (!current) {
      return false;
    }

    this.saving = true;
    this.error = null;

    try {
      await deleteAnnotation(current.id);
      this.items = this.items.filter((item) => item.id !== current.id);
      this.selectedId = null;
      log.info("annotation deleted", { id: current.id });
      return true;
    } catch (error: unknown) {
      log.error("failed to delete annotation", { id: current.id, err: error });
      this.error = "annotations.error.delete";
      return false;
    } finally {
      this.saving = false;
    }
  }

  #replaceItem(updated: AnnotationDto): void {
    this.items = this.items.map((item) => (item.id === updated.id ? updated : item));
  }
}
