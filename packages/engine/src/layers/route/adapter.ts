/**
 * Route overlay GPU adapter: owns the fixed-capacity sample, segment, height, and uniform buffers
 * (`3,408,128` bytes total with `debugProbe` off), the height compute pipelines, the 2.5D visible,
 * 2.5D x-ray, 2D flat, stop-marker, and picking render pipelines, and (only when `debugProbe: true`)
 * the heights readback staging buffer.
 */

import screenLineSource from "../../camera/screen-line.wgsl?raw";
import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor } from "../../core/resources.js";
import type { TerrainSurfaceSource } from "../../core/terrain-surface.js";
import {
  PICK_DEPTH_SOURCE,
  type PickDepthSource,
  pickColorTargets,
  pickFragmentEntryPoint,
} from "../../tiles/overlay-variants.js";
import surfaceSource from "../../tiles/terrain-surface.wgsl?raw";
import { MAX_ROUTE_SAMPLES, ROUTE_SAMPLE_BYTES, ROUTE_SEGMENT_BYTES } from "./planner.js";
import heightsSource from "./route-heights.wgsl?raw";
import routeSource from "./route.wgsl?raw";

/** Combined WGSL source for the route height compute pass (shared terrain surface + compute kernels). */
export const ROUTE_HEIGHTS_SHADER_SOURCE = `${surfaceSource}\n${heightsSource}`;

/** Combined WGSL source for the route render and picking passes (shared screen-line helpers + render passes). */
export const ROUTE_RENDER_SHADER_SOURCE = `${screenLineSource}\n${routeSource}`;

/** Resource id of the fixed 65,536-sample storage buffer (2 MiB). */
export const ROUTE_SAMPLES_BUFFER_ID = "route/samples";

/** Resource id of the fixed 65,536-segment storage buffer (1 MiB). */
export const ROUTE_SEGMENTS_BUFFER_ID = "route/segments";

/** Resource id of the fixed 65,536-height compute output storage buffer (256 KiB). */
export const ROUTE_HEIGHTS_BUFFER_ID = "route/heights";

/** Resource id of the 256-byte frame/compute uniform buffer. */
export const ROUTE_UNIFORM_BUFFER_ID = "route/uniform";

/** Resource id of the optional heights readback staging buffer (`debugProbe: true` only). */
export const ROUTE_PROBE_STAGING_BUFFER_ID = "route/probe-staging";

/** Byte size of the sample storage buffer (`65,536 * 32 = 2,097,152` B). */
export const ROUTE_SAMPLES_BUFFER_BYTES = MAX_ROUTE_SAMPLES * ROUTE_SAMPLE_BYTES;

/** Byte size of the segment storage buffer (`65,536 * 16 = 1,048,576` B). */
export const ROUTE_SEGMENTS_BUFFER_BYTES = MAX_ROUTE_SAMPLES * ROUTE_SEGMENT_BYTES;

/** Byte size of the heights storage buffer (`65,536 * 4 = 262,144` B). */
export const ROUTE_HEIGHTS_BUFFER_BYTES = MAX_ROUTE_SAMPLES * 4;

/** Byte size of the route uniform buffer (`256` B). */
export const ROUTE_UNIFORM_BUFFER_BYTES = 256;

/** Total VRAM bytes registered in `instance-buffer` when `debugProbe` is off (`3,408,128` B). */
export const ROUTE_TOTAL_VRAM_BYTES =
  ROUTE_SAMPLES_BUFFER_BYTES + ROUTE_SEGMENTS_BUFFER_BYTES + ROUTE_HEIGHTS_BUFFER_BYTES + ROUTE_UNIFORM_BUFFER_BYTES;

/** Workgroup size of all route height compute kernels. */
const COMPUTE_WORKGROUP_SIZE = 64;

/** Byte offset of `pass_info.y` (`pick_base_id`) inside the 256-byte uniform buffer. */
const PICK_BASE_ID_BYTE_OFFSET = 29 * 4;

/** Vertices per instanced quad (two triangles). */
const QUAD_VERTICES = 6;

/** Standard alpha blending state used by visible, x-ray, flat, and stop-marker passes. */
const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
};

/**
 * Inputs written into the 256-byte route uniform buffer.
 */
export interface RouteUniformValues {
  /** Column-major 16-float RTC view-projection matrix relative to the route origin. */
  readonly vp: Float32Array;
  /** Displayed height scale `S = 0.55 * tilt` (`0` in 2D). */
  readonly scale: number;
  /** Perspective projection Y scale `P11 = 1 / tan(fovY / 2)`. */
  readonly p11: number;
  /** Viewport width in pixels. */
  readonly viewportWidth: number;
  /** Viewport height in pixels. */
  readonly viewportHeight: number;
  /** Camera eye X relative to route origin, yards. */
  readonly eyeRtcX: number;
  /** Camera eye Y relative to route origin, yards. */
  readonly eyeRtcY: number;
  /** Camera eye Z in yards. */
  readonly eyeRtcZ: number;
  /** `1` in flat 2D, `0` in 2.5D. */
  readonly is2d: number;
  /** `routeOrigin.x - terrainOrigin.x`, yards. */
  readonly originDeltaX: number;
  /** `routeOrigin.y - terrainOrigin.y`, yards. */
  readonly originDeltaY: number;
  /** Total drawn terrain tile records available in `terrain.frameBuffer`. */
  readonly tileCount: number;
  /** Active route sample count. */
  readonly sampleCount: number;
  /** Active route segment count. */
  readonly segmentCount: number;
  /** Sample index of the first stop marker (or `sampleCount` when none). */
  readonly firstStopSample: number;
}

/**
 * GPU adapter for the route overlay layer.
 */
export class RouteGpu {
  /** Compute pipeline computing base terrain, structure, and air heights. */
  private heightsBasePipeline: GPUComputePipeline | undefined;
  /** Compute pipeline adding transfer-arc raise on arc segments. */
  private heightsArcPipeline: GPUComputePipeline | undefined;
  /** Compute pipeline applying terminal blend after base heights settle. */
  private heightsBlendPipeline: GPUComputePipeline | undefined;
  /** 2.5D visible ribbon render pipeline (`depthCompare: "greater-equal"`, no depth write). */
  private visiblePipeline: GPURenderPipeline | undefined;
  /** 2.5D x-ray ribbon render pipeline (`depthCompare: "less"`, 45% alpha dashed). */
  private xrayPipeline: GPURenderPipeline | undefined;
  /** 2D flat ribbon render pipeline (`depthCompare: "always"`). */
  private flatPipeline: GPURenderPipeline | undefined;
  /** Stop-marker disc/ring render pipeline (`depthCompare: "always"`). */
  private stopPipeline: GPURenderPipeline | undefined;
  /** Leg picking render pipeline (`depthCompare: "always"`, `pickColorTargets`). */
  private pickPipeline: GPURenderPipeline | undefined;
  /** Compute bind group layout. */
  private computeLayout: GPUBindGroupLayout | undefined;
  /** Render bind group layout. */
  private renderLayout: GPUBindGroupLayout | undefined;
  /** Cached render bind group (constant after `build`). */
  private renderGroup: GPUBindGroup | undefined;
  /** Cached compute bind group rebuilt when terrain buffers or DEM change. */
  private computeGroup: GPUBindGroup | undefined;
  /** Terrain resources currently bound in {@link computeGroup}. */
  private boundTerrain:
    | {
        readonly frameBuffer: GPUBuffer | null;
        readonly recordOffsetBytes: number;
        readonly demView: GPUTextureView | null;
        readonly demSampler: GPUSampler | null;
      }
    | undefined;
  /** Lazily created 1x1 `2d-array` fallback DEM texture when terrain DEM is not yet bound. */
  private fallbackDemTexture: GPUTexture | undefined;
  /** Lazily created view of {@link fallbackDemTexture}. */
  private fallbackDemView: GPUTextureView | undefined;
  /** Lazily created nearest sampler for {@link fallbackDemTexture}. */
  private fallbackDemSampler: GPUSampler | undefined;
  /** Optional `MAP_READ` staging buffer allocated only when `debugProbe: true`. */
  private probeStagingBuffer: GPUBuffer | undefined;
  /** Preallocated 256-byte scratch buffer for uniform writes. */
  private readonly uniformBuffer = new ArrayBuffer(ROUTE_UNIFORM_BUFFER_BYTES);
  /** Float32 view over {@link uniformBuffer}. */
  private readonly uniformF32 = new Float32Array(this.uniformBuffer);
  /** Uint32 view over {@link uniformBuffer}. */
  private readonly uniformU32 = new Uint32Array(this.uniformBuffer);
  /** 4-byte scratch array for writing `pick_base_id`. */
  private readonly pickBaseScratch = new Uint32Array(1);
  /** Whether the uniform buffer has been written at least once. */
  private uniformWritten = false;
  /** Resource IDs registered in `ctx.registry`. */
  private readonly ownedIds: string[] = [];
  /** Whether `dispose` has been called. */
  private disposed = false;

  /**
   * Creates the route GPU adapter. Call {@link build} before use.
   *
   * @param ctx - Active layer render context.
   * @param debugProbe - Whether to allocate the heights readback staging buffer.
   * @param pickDepthSource - Pick depth source variant (defaults to {@link PICK_DEPTH_SOURCE}).
   */
  constructor(
    private readonly ctx: LayerContext,
    readonly debugProbe: boolean,
    readonly pickDepthSource: PickDepthSource = PICK_DEPTH_SOURCE,
  ) {}

  /**
   * Registers and allocates fixed-size route buffers and creates all compute and render pipelines.
   *
   * @throws {Error} When the VRAM registry rejects a buffer descriptor.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const samplesDesc: BufferDescriptor = {
      kind: "buffer",
      id: ROUTE_SAMPLES_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "route/samples",
      version: 0,
      bytes: ROUTE_SAMPLES_BUFFER_BYTES,
      size: ROUTE_SAMPLES_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    };
    this.register(samplesDesc);
    const samplesBuf = ctx.buffers.allocate(samplesDesc);

    const segmentsDesc: BufferDescriptor = {
      kind: "buffer",
      id: ROUTE_SEGMENTS_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "route/segments",
      version: 0,
      bytes: ROUTE_SEGMENTS_BUFFER_BYTES,
      size: ROUTE_SEGMENTS_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    };
    this.register(segmentsDesc);
    const segmentsBuf = ctx.buffers.allocate(segmentsDesc);

    const heightsDesc: BufferDescriptor = {
      kind: "buffer",
      id: ROUTE_HEIGHTS_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "route/heights",
      version: 0,
      bytes: ROUTE_HEIGHTS_BUFFER_BYTES,
      size: ROUTE_HEIGHTS_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    };
    this.register(heightsDesc);
    const heightsBuf = ctx.buffers.allocate(heightsDesc);

    const uniformDesc: BufferDescriptor = {
      kind: "buffer",
      id: ROUTE_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "route/uniform",
      version: 0,
      bytes: ROUTE_UNIFORM_BUFFER_BYTES,
      size: ROUTE_UNIFORM_BUFFER_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(uniformDesc);
    const uniformBuf = ctx.buffers.allocate(uniformDesc);

    if (this.debugProbe) {
      const stagingDesc: BufferDescriptor = {
        kind: "buffer",
        id: ROUTE_PROBE_STAGING_BUFFER_ID,
        class: "instance-buffer",
        sourceUrl: "route/probe-staging",
        version: 0,
        bytes: ROUTE_HEIGHTS_BUFFER_BYTES,
        size: ROUTE_HEIGHTS_BUFFER_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      };
      this.register(stagingDesc);
      this.probeStagingBuffer = ctx.buffers.allocate(stagingDesc);
    }

    this.computeLayout = gpu.createBindGroupLayout({
      label: "route-compute-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        },
      ],
    });

    this.renderLayout = gpu.createBindGroupLayout({
      label: "route-render-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      ],
    });

    this.renderGroup = gpu.createBindGroup({
      label: "route-render-group",
      layout: this.renderLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: samplesBuf } },
        { binding: 2, resource: { buffer: segmentsBuf } },
        { binding: 3, resource: { buffer: heightsBuf } },
      ],
    });

    const computePipelineLayout = gpu.createPipelineLayout({
      label: "route-compute-pipeline-layout",
      bindGroupLayouts: [this.computeLayout],
    });

    const renderPipelineLayout = gpu.createPipelineLayout({
      label: "route-render-pipeline-layout",
      bindGroupLayouts: [this.renderLayout],
    });

    const heightsModule = gpu.createShaderModule({
      label: "route-heights-shader",
      code: ROUTE_HEIGHTS_SHADER_SOURCE,
    });

    const renderModule = gpu.createShaderModule({
      label: "route-render-shader",
      code: ROUTE_RENDER_SHADER_SOURCE,
    });

    gpu.pushErrorScope("validation");

    this.heightsBasePipeline = gpu.createComputePipeline({
      label: "route-heights-base",
      layout: computePipelineLayout,
      compute: { module: heightsModule, entryPoint: "cs_heights_base" },
    });

    this.heightsArcPipeline = gpu.createComputePipeline({
      label: "route-heights-arc",
      layout: computePipelineLayout,
      compute: { module: heightsModule, entryPoint: "cs_heights_arc" },
    });

    this.heightsBlendPipeline = gpu.createComputePipeline({
      label: "route-heights-blend",
      layout: computePipelineLayout,
      compute: { module: heightsModule, entryPoint: "cs_heights_blend" },
    });

    this.visiblePipeline = gpu.createRenderPipeline({
      label: "route-visible",
      layout: renderPipelineLayout,
      vertex: { module: renderModule, entryPoint: "vs_visible" },
      fragment: {
        module: renderModule,
        entryPoint: "fs_visible",
        targets: [{ format: ctx.canvasFormat, blend: ALPHA_BLEND }],
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "greater-equal" },
    });

    this.xrayPipeline = gpu.createRenderPipeline({
      label: "route-xray",
      layout: renderPipelineLayout,
      vertex: { module: renderModule, entryPoint: "vs_xray" },
      fragment: {
        module: renderModule,
        entryPoint: "fs_xray",
        targets: [{ format: ctx.canvasFormat, blend: ALPHA_BLEND }],
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "less" },
    });

    this.flatPipeline = gpu.createRenderPipeline({
      label: "route-flat",
      layout: renderPipelineLayout,
      vertex: { module: renderModule, entryPoint: "vs_flat" },
      fragment: {
        module: renderModule,
        entryPoint: "fs_flat",
        targets: [{ format: ctx.canvasFormat, blend: ALPHA_BLEND }],
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });

    this.stopPipeline = gpu.createRenderPipeline({
      label: "route-stops",
      layout: renderPipelineLayout,
      vertex: { module: renderModule, entryPoint: "vs_stop" },
      fragment: {
        module: renderModule,
        entryPoint: "fs_stop",
        targets: [{ format: ctx.canvasFormat, blend: ALPHA_BLEND }],
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });

    this.pickPipeline = gpu.createRenderPipeline({
      label: `route-pick-${this.pickDepthSource}`,
      layout: renderPipelineLayout,
      vertex: { module: renderModule, entryPoint: "vs_pick" },
      fragment: {
        module: renderModule,
        entryPoint: pickFragmentEntryPoint(this.pickDepthSource),
        targets: pickColorTargets(this.pickDepthSource),
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });

    this.reportValidation();
  }

  /**
   * Marks every owned buffer as used in the current frame so VRAM LRU never evicts them.
   */
  touchOwned(): void {
    for (const id of this.ownedIds) {
      this.ctx.registry.touch(id);
    }
  }

  /**
   * Writes the 256-byte uniform buffer via `queue.writeBuffer` from the preallocated scratch array
   * only when any value changed.
   *
   * @param values - Current frame and compute parameters.
   * @returns `true` when a GPU write was issued.
   */
  writeFrameUniformIfDirty(values: RouteUniformValues): boolean {
    const f32 = this.uniformF32;
    const u32 = this.uniformU32;
    let dirty = !this.uniformWritten;

    for (let i = 0; i < 16; i += 1) {
      const next = values.vp[i] ?? 0;
      if (f32[i] !== next) {
        f32[i] = next;
        dirty = true;
      }
    }

    const floatFields = [
      values.scale,
      values.p11,
      values.viewportWidth,
      values.viewportHeight,
      values.eyeRtcX,
      values.eyeRtcY,
      values.eyeRtcZ,
      values.is2d,
      values.originDeltaX,
      values.originDeltaY,
      values.tileCount,
      values.sampleCount,
    ];
    for (let i = 0; i < floatFields.length; i += 1) {
      const next = Math.fround(floatFields[i] as number);
      if (f32[16 + i] !== next) {
        f32[16 + i] = next;
        dirty = true;
      }
    }

    const segCountU = values.segmentCount >>> 0;
    if (u32[28] !== segCountU) {
      u32[28] = segCountU;
      dirty = true;
    }
    const firstStopU = values.firstStopSample >>> 0;
    if (u32[30] !== firstStopU) {
      u32[30] = firstStopU;
      dirty = true;
    }

    if (!dirty) {
      return false;
    }

    const buffer = this.ctx.buffers.get(ROUTE_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, this.uniformBuffer, 0, ROUTE_UNIFORM_BUFFER_BYTES);
    this.uniformWritten = true;
    return true;
  }

  /**
   * Writes a byte slice into the sample storage buffer. Called from `ctx.uploads`.
   *
   * @param byteOffset - Destination byte offset in `route/samples`.
   * @param data - Source byte slice.
   * @returns `true` when the write ran.
   */
  writeSampleSlice(byteOffset: number, data: Uint8Array): boolean {
    const buffer = this.ctx.buffers.get(ROUTE_SAMPLES_BUFFER_ID);
    if (buffer === undefined || data.byteLength === 0) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, byteOffset, data.buffer, data.byteOffset, data.byteLength);
    return true;
  }

  /**
   * Writes a byte slice into the segment storage buffer. Called from `ctx.uploads` or dirty emphasis updates.
   *
   * @param byteOffset - Destination byte offset in `route/segments`.
   * @param data - Source byte slice.
   * @returns `true` when the write ran.
   */
  writeSegmentSlice(byteOffset: number, data: Uint8Array): boolean {
    const buffer = this.ctx.buffers.get(ROUTE_SEGMENTS_BUFFER_ID);
    if (buffer === undefined || data.byteLength === 0) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, byteOffset, data.buffer, data.byteOffset, data.byteLength);
    return true;
  }

  /**
   * Encodes the route height compute dispatches (`cs_heights_base`, optional `cs_heights_arc`, then
   * `cs_heights_blend`) in the active compute pass.
   *
   * @param pass - Active compute phase context.
   * @param terrain - Displayed terrain surface source.
   * @param sampleCount - Number of active route samples.
   * @param segmentCount - Number of active route segments.
   * @param hasTransferArcs - Whether any segment has `SEGMENT_FLAG_TRANSFER_ARC`.
   * @returns `true` when dispatches were encoded.
   */
  encodeCompute(
    pass: LayerPassContext,
    terrain: TerrainSurfaceSource,
    sampleCount: number,
    segmentCount: number,
    hasTransferArcs: boolean,
  ): boolean {
    if (
      pass.computePass === null ||
      sampleCount <= 0 ||
      this.heightsBasePipeline === undefined ||
      this.heightsArcPipeline === undefined ||
      this.heightsBlendPipeline === undefined
    ) {
      return false;
    }
    const group = this.ensureComputeBindGroup(terrain);
    if (group === undefined) {
      return false;
    }

    const sampleGroups = Math.ceil(sampleCount / COMPUTE_WORKGROUP_SIZE);
    pass.computePass.setBindGroup(0, group);
    pass.computePass.setPipeline(this.heightsBasePipeline);
    pass.computePass.dispatchWorkgroups(sampleGroups);

    if (hasTransferArcs && segmentCount > 0) {
      const segGroups = Math.ceil(segmentCount / COMPUTE_WORKGROUP_SIZE);
      pass.computePass.setPipeline(this.heightsArcPipeline);
      pass.computePass.dispatchWorkgroups(segGroups);
    }

    pass.computePass.setPipeline(this.heightsBlendPipeline);
    pass.computePass.dispatchWorkgroups(sampleGroups);
    return true;
  }

  /**
   * Encodes visible, x-ray (2.5D only), or flat (2D) segment draws followed by stop markers in the
   * `"transparent"` render pass.
   *
   * @param pass - Active render pass context.
   * @param segmentCount - Number of active segments to draw.
   * @param stopTailCount - Number of tail samples starting at `firstStopSample` to scan for stop markers.
   * @param is2d - `true` in flat 2D view, `false` in 2.5D.
   */
  encodeTransparent(pass: LayerPassContext, segmentCount: number, stopTailCount: number, is2d: boolean): void {
    if (pass.renderPass === null || this.renderGroup === undefined) {
      return;
    }
    const rp = pass.renderPass;
    rp.setBindGroup(0, this.renderGroup);

    if (segmentCount > 0) {
      if (is2d) {
        if (this.flatPipeline !== undefined) {
          rp.setPipeline(this.flatPipeline);
          rp.draw(QUAD_VERTICES, segmentCount, 0, 0);
        }
      } else {
        if (this.visiblePipeline !== undefined) {
          rp.setPipeline(this.visiblePipeline);
          rp.draw(QUAD_VERTICES, segmentCount, 0, 0);
        }
        if (this.xrayPipeline !== undefined) {
          rp.setPipeline(this.xrayPipeline);
          rp.draw(QUAD_VERTICES, segmentCount, 0, 0);
        }
      }
    }

    if (stopTailCount > 0 && this.stopPipeline !== undefined) {
      rp.setPipeline(this.stopPipeline);
      rp.draw(QUAD_VERTICES, stopTailCount, 0, 0);
    }
  }

  /**
   * Writes `pickBaseId` into the uniform buffer and encodes leg picking draws in the `"picking"` phase.
   *
   * @param pass - Active picking phase context.
   * @param segmentCount - Number of active segments.
   * @param pickBaseId - First monotonic pick id allocated for the route's drawn legs.
   */
  encodePick(pass: LayerPassContext, segmentCount: number, pickBaseId: number): void {
    if (
      pass.renderPass === null ||
      segmentCount <= 0 ||
      this.pickPipeline === undefined ||
      this.renderGroup === undefined
    ) {
      return;
    }
    const uniformBuf = this.ctx.buffers.get(ROUTE_UNIFORM_BUFFER_ID);
    if (uniformBuf === undefined) {
      return;
    }
    this.pickBaseScratch[0] = pickBaseId >>> 0;
    this.uniformU32[29] = pickBaseId >>> 0;
    this.ctx.gpu.queue.writeBuffer(
      uniformBuf,
      PICK_BASE_ID_BYTE_OFFSET,
      this.pickBaseScratch.buffer,
      this.pickBaseScratch.byteOffset,
      4,
    );
    pass.renderPass.setBindGroup(0, this.renderGroup);
    pass.renderPass.setPipeline(this.pickPipeline);
    pass.renderPass.draw(QUAD_VERTICES, segmentCount, 0, 0);
  }

  /**
   * Copies `sampleCount` floats from `route/heights` to the optional `debugProbe` staging buffer and maps it
   * asynchronously to return a CPU copy. Returns `null` when `debugProbe` is disabled or disposed.
   *
   * @param sampleCount - Number of computed height floats to read back.
   * @returns A CPU copy of the computed heights, or `null`.
   */
  async readbackProbeHeights(sampleCount: number): Promise<Float32Array | null> {
    if (!this.debugProbe || this.disposed || sampleCount <= 0) {
      return null;
    }
    const heightsBuf = this.ctx.buffers.get(ROUTE_HEIGHTS_BUFFER_ID);
    const stagingBuf = this.probeStagingBuffer;
    if (heightsBuf === undefined || stagingBuf === undefined) {
      return null;
    }
    const copyBytes = Math.min(sampleCount, MAX_ROUTE_SAMPLES) * 4;
    const encoder = this.ctx.gpu.createCommandEncoder({ label: "route-probe-readback" });
    encoder.copyBufferToBuffer(heightsBuf, 0, stagingBuf, 0, copyBytes);
    this.ctx.gpu.queue.submit([encoder.finish()]);
    await stagingBuf.mapAsync(GPUMapMode.READ, 0, copyBytes);
    if (this.isDisposed()) {
      stagingBuf.unmap();
      return null;
    }
    const mapped = stagingBuf.getMappedRange(0, copyBytes);
    const copy = new Float32Array(mapped.slice(0));
    stagingBuf.unmap();
    return copy;
  }

  /**
   * Returns whether this GPU adapter has been disposed.
   *
   * @returns `true` after {@link dispose}.
   */
  private isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Releases all owned GPU buffers, fallback resources, and registry entries.
   */
  dispose(): void {
    this.disposed = true;
    for (const id of this.ownedIds) {
      this.ctx.buffers.release(id);
      this.ctx.registry.remove(id);
    }
    this.ownedIds.length = 0;
    this.fallbackDemTexture?.destroy();
    this.fallbackDemTexture = undefined;
    this.fallbackDemView = undefined;
    this.fallbackDemSampler = undefined;
    this.probeStagingBuffer = undefined;
    this.computeGroup = undefined;
    this.boundTerrain = undefined;
    this.renderGroup = undefined;
    this.heightsBasePipeline = undefined;
    this.heightsArcPipeline = undefined;
    this.heightsBlendPipeline = undefined;
    this.visiblePipeline = undefined;
    this.xrayPipeline = undefined;
    this.flatPipeline = undefined;
    this.stopPipeline = undefined;
    this.pickPipeline = undefined;
  }

  /**
   * Builds or reuses the compute bind group matching the current terrain surface buffers and DEM view.
   *
   * @param terrain - Displayed terrain surface source.
   * @returns Ready compute bind group, or `undefined` if buffers are unavailable.
   */
  private ensureComputeBindGroup(terrain: TerrainSurfaceSource): GPUBindGroup | undefined {
    const demView = terrain.dem?.view ?? null;
    const demSampler = terrain.dem?.sampler ?? null;
    if (
      this.computeGroup !== undefined &&
      this.boundTerrain !== undefined &&
      this.boundTerrain.frameBuffer === terrain.frameBuffer &&
      this.boundTerrain.recordOffsetBytes === terrain.recordOffsetBytes &&
      this.boundTerrain.demView === demView &&
      this.boundTerrain.demSampler === demSampler
    ) {
      return this.computeGroup;
    }

    const uniformBuf = this.ctx.buffers.get(ROUTE_UNIFORM_BUFFER_ID);
    const samplesBuf = this.ctx.buffers.get(ROUTE_SAMPLES_BUFFER_ID);
    const segmentsBuf = this.ctx.buffers.get(ROUTE_SEGMENTS_BUFFER_ID);
    const heightsBuf = this.ctx.buffers.get(ROUTE_HEIGHTS_BUFFER_ID);
    if (
      this.computeLayout === undefined ||
      uniformBuf === undefined ||
      samplesBuf === undefined ||
      segmentsBuf === undefined ||
      heightsBuf === undefined
    ) {
      return undefined;
    }

    const terrainBinding: GPUBufferBinding =
      terrain.frameBuffer !== null
        ? { buffer: terrain.frameBuffer, offset: terrain.recordOffsetBytes }
        : { buffer: segmentsBuf, offset: 0 };

    let resolvedView = demView;
    let resolvedSampler = demSampler;
    if (resolvedView === null || resolvedSampler === null) {
      if (this.fallbackDemTexture === undefined) {
        this.fallbackDemTexture = this.ctx.gpu.createTexture({
          label: "route-fallback-dem",
          size: { width: 1, height: 1, depthOrArrayLayers: 1 },
          mipLevelCount: 1,
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING,
        });
        this.fallbackDemView = this.fallbackDemTexture.createView({ dimension: "2d-array" });
        this.fallbackDemSampler = this.ctx.gpu.createSampler({
          label: "route-fallback-dem-sampler",
          magFilter: "nearest",
          minFilter: "nearest",
          mipmapFilter: "nearest",
        });
      }
      resolvedView = this.fallbackDemView as GPUTextureView;
      resolvedSampler = this.fallbackDemSampler as GPUSampler;
    }

    this.computeGroup = this.ctx.gpu.createBindGroup({
      label: "route-compute-group",
      layout: this.computeLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: samplesBuf } },
        { binding: 2, resource: { buffer: segmentsBuf } },
        { binding: 3, resource: { buffer: heightsBuf } },
        { binding: 4, resource: terrainBinding },
        { binding: 5, resource: resolvedSampler },
        { binding: 6, resource: resolvedView },
      ],
    });
    this.boundTerrain = {
      frameBuffer: terrain.frameBuffer,
      recordOffsetBytes: terrain.recordOffsetBytes,
      demView,
      demSampler,
    };
    return this.computeGroup;
  }

  /**
   * Registers a descriptor in `ctx.registry` and records its ID for per-frame touching and cleanup.
   *
   * @param descriptor - Resource descriptor to register.
   * @throws {Error} When the registry refuses the descriptor.
   */
  private register(descriptor: ResourceDescriptor): void {
    if (!this.ctx.registry.register(descriptor)) {
      throw new Error(`VRAM budget rejected ${descriptor.id} (${String(descriptor.bytes)} B)`);
    }
    this.ownedIds.push(descriptor.id);
  }

  /**
   * Drains the validation error scope pushed around pipeline creation and logs any error.
   */
  private reportValidation(): void {
    void this.ctx.gpu.popErrorScope().then((err) => {
      if (err !== null && !this.disposed) {
        this.ctx.logger.error("route.pipeline_validation", new Error(err.message), {});
      }
    });
  }
}
