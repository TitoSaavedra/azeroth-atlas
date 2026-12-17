/**
 * Terrain GPU adapter: the DEM texture array, the shared grid mesh, the frame buffer, the pipeline and the bind group.
 * Layers may use only `RenderContext` and `LayerPassContext`, so the adapter takes the context and imports nothing
 * from other layers (map-renderer E4, E6).
 */
import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, TextureDescriptor, ResourceDescriptor } from "../../core/resources.js";
import type { TerrainLodIndex, TerrainLodPack, TerrainLodSlice } from "./planner.js";
import { pickColorTargets, pickFragmentEntryPoint } from "../../tiles/overlay-variants.js";
import surfaceSource from "../../tiles/terrain-surface.wgsl?raw";
import terrainSource from "./terrain.wgsl?raw";

/** Shader module source: the shared surface functions first, then the terrain pass that calls them. */
export const TERRAIN_SHADER_SOURCE = `${surfaceSource}\n${terrainSource}`;

/** Resource id of the DEM texture array. */
export const DEM_TEXTURE_ID = "terrain/dem";

/** Resource id of the 1 x 1 stand-in used when no imagery texture is bound. */
export const NO_IMAGERY_TEXTURE_ID = "terrain/no-imagery";

/** VRAM bytes occupied by the 1 x 1 RGBA8 stand-in texture in the `dem` resource class. */
export const NO_IMAGERY_TEXTURE_BYTES = 4;

/** Resource id of the shared grid vertices. */
export const GRID_VERTEX_BUFFER_ID = "terrain/grid";

/** Resource id of the shared grid indices. */
export const GRID_INDEX_BUFFER_ID = "terrain/grid-index";

/** Resource id of the frame buffer (uniform header and tile instances). */
export const TERRAIN_FRAME_BUFFER_ID = "terrain/frame";

/** Bytes reserved at the front of the frame buffer for the uniform. Instances start after it. */
export const TERRAIN_HEADER_BYTES = 256;

/** Floats of the header used by the uniform (96 bytes). */
export const TERRAIN_HEADER_FLOATS = 24;

/** Bytes of one tile instance: three `vec4<f32>` (rect, DEM, imagery). */
export const TERRAIN_INSTANCE_BYTES = 48;

/** Floats of one tile instance. */
export const TERRAIN_INSTANCE_FLOATS = TERRAIN_INSTANCE_BYTES / 4;

/** Most terrain tiles one frame may draw. */
export const MAX_TERRAIN_DRAWS = 1024;

/** Bytes of the uniform block. */
const UNIFORM_BYTES = 96;

/** Bytes of one grid vertex (three floats). */
const GRID_VERTEX_BYTES = 12;

/** Sampler descriptor for 24-bit Terrain-RGB DEM sampling: strictly nearest to prevent byte-carry spikes. */
export const DEM_SAMPLER_DESCRIPTOR: GPUSamplerDescriptor = {
  label: "terrain-dem-sampler",
  magFilter: "nearest",
  minFilter: "nearest",
  mipmapFilter: "nearest",
  addressModeU: "clamp-to-edge",
  addressModeV: "clamp-to-edge",
};

/** Sampler descriptor for terrain surface imagery: linear filtering, single mip level. */
export const IMAGERY_SAMPLER_DESCRIPTOR: GPUSamplerDescriptor = {
  label: "terrain-imagery-sampler",
  magFilter: "linear",
  minFilter: "linear",
  mipmapFilter: "nearest",
  addressModeU: "clamp-to-edge",
  addressModeV: "clamp-to-edge",
};

/** One contiguous instanced draw batch targeting a single terrain mesh LOD. */
export interface TerrainLodBatch {
  /** Mesh LOD index (`0` = `32x32`, `1` = `16x16`, `2` = `8x8`). */
  readonly lod: TerrainLodIndex;
  /** Starting instance offset in the frame buffer's instance section. */
  readonly firstInstance: number;
  /** Number of instances to draw for this LOD. */
  readonly instanceCount: number;
}

/** Byte offset of the uint32 pick ID stored in `frame.sun.w`. */
const TERRAIN_PICK_ID_OFFSET = 23 * 4;

/**
 * GPU objects of the terrain layer.
 */
export class TerrainGpu {
  /** Render pipeline. */
  private pipeline: GPURenderPipeline | undefined;
  /** Lazily created picking render pipeline (`r32uint` target). */
  private pickPipeline: GPURenderPipeline | undefined;
  /** Cached shader module reused for the picking pipeline. */
  private shaderModule: GPUShaderModule | undefined;
  /** Bind group layout. */
  private layout: GPUBindGroupLayout | undefined;
  /** Reusable 4-byte scratch buffer for writing the terrain pick ID. */
  private readonly pickIdScratch = new Uint32Array(1);
  /** Dedicated nearest sampler for Terrain-RGB DEM texels. */
  private demSampler: GPUSampler | undefined;
  /** Linear sampler for draped imagery color texels. */
  private imagerySampler: GPUSampler | undefined;
  /** Array view of the DEM texture, created once per texture object and shared by the bind group and the surface. */
  private demView: { readonly texture: GPUTexture; readonly view: GPUTextureView } | undefined;
  /** The `{ view, sampler }` pair published as the surface DEM, kept so equal frames return the same object. */
  private demSurfaceObject: { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null = null;
  /** Bind group, rebuilt when the DEM or imagery texture object changes. */
  private bindGroup: GPUBindGroup | undefined;
  /** Textures the bind group was built for. */
  private bound: { readonly dem: GPUTexture; readonly imagery: GPUTexture } | undefined;
  /** Per-LOD slice metadata for the combined `uint16` index buffer. */
  private lodSlices: readonly [TerrainLodSlice, TerrainLodSlice, TerrainLodSlice] | undefined;

  /**
   * Creates the adapter. Call {@link TerrainGpu.build} before use.
   *
   * @param ctx - The layer context of the current device.
   * @param demSlots - Layers of the DEM texture array.
   */
  constructor(
    private readonly ctx: LayerContext,
    private readonly demSlots: number,
  ) {}

  /**
   * Bytes of the frame buffer, sized for the largest draw count.
   *
   * @returns The byte size of the terrain frame buffer.
   */
  static get frameBufferBytes(): number {
    return TERRAIN_HEADER_BYTES + MAX_TERRAIN_DRAWS * TERRAIN_INSTANCE_BYTES;
  }

  /**
   * Registers and allocates every resource, uploads the combined 3-LOD shared mesh directly to the GPU, and creates
   * the pipeline with dedicated nearest DEM and linear imagery samplers and back-face culling.
   * Multi-layer DEM texture zero-clearing is performed on the GPU inside `TexturePool.allocate()`.
   *
   * @param pack - Combined 3-LOD mesh pack (`32x32`, `16x16`, `8x8`) with `uint16` indices.
   * @param demSlotBytes - Byte size of one DEM texture array layer.
   * @throws {Error} When the device rejects a resource.
   */
  build(pack: TerrainLodPack, demSlotBytes: number): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const demDescriptor: TextureDescriptor = {
      kind: "texture",
      id: DEM_TEXTURE_ID,
      class: "dem",
      sourceUrl: "tiles/dem",
      version: 0,
      bytes: this.demSlots * demSlotBytes,
      width: 512,
      height: 512,
      layers: this.demSlots,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };
    this.register(demDescriptor);
    ctx.textures.allocate(demDescriptor);

    const standInDescriptor: TextureDescriptor = {
      kind: "texture",
      id: NO_IMAGERY_TEXTURE_ID,
      class: "dem",
      sourceUrl: "tiles/world",
      version: 0,
      bytes: NO_IMAGERY_TEXTURE_BYTES,
      width: 1,
      height: 1,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };
    this.register(standInDescriptor);
    ctx.textures.allocate(standInDescriptor);
    ctx.textures.writeSubresource(NO_IMAGERY_TEXTURE_ID, 0, 0, new Uint8Array([0, 0, 0, 255]), 4, 1);

    const vertexDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: GRID_VERTEX_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "terrain/grid",
      version: 0,
      bytes: pack.vertices.byteLength,
      size: pack.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    this.register(vertexDescriptor);
    const vertexBuffer = ctx.buffers.allocate(vertexDescriptor);
    gpu.queue.writeBuffer(vertexBuffer, 0, pack.vertices.buffer, pack.vertices.byteOffset, pack.vertices.byteLength);

    const indexDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: GRID_INDEX_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "terrain/grid",
      version: 0,
      bytes: pack.indices.byteLength,
      size: pack.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    };
    this.register(indexDescriptor);
    const indexBuffer = ctx.buffers.allocate(indexDescriptor);
    gpu.queue.writeBuffer(indexBuffer, 0, pack.indices.buffer, pack.indices.byteOffset, pack.indices.byteLength);
    this.lodSlices = pack.lods;

    const frameDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: TERRAIN_FRAME_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "terrain/frame",
      version: 0,
      bytes: TerrainGpu.frameBufferBytes,
      size: TerrainGpu.frameBufferBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    };
    this.register(frameDescriptor);
    ctx.buffers.allocate(frameDescriptor);

    this.demSampler = gpu.createSampler(DEM_SAMPLER_DESCRIPTOR);
    this.imagerySampler = gpu.createSampler(IMAGERY_SAMPLER_DESCRIPTOR);
    this.layout = gpu.createBindGroupLayout({
      label: "terrain-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, sampler: { type: "non-filtering" } },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        {
          binding: 4,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        },
      ],
    });

    const module = gpu.createShaderModule({ label: "terrain-shader", code: TERRAIN_SHADER_SOURCE });
    this.shaderModule = module;
    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "terrain-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: GRID_VERTEX_BYTES,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
          },
          {
            arrayStride: TERRAIN_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x4" },
              { shaderLocation: 2, offset: 16, format: "float32x4" },
              { shaderLocation: 3, offset: 32, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [
          {
            format: ctx.canvasFormat,
            blend: {
              color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: true, depthCompare: "greater-equal" },
    });
    this.reportValidation();
  }

  /**
   * Returns the DEM texture object, if it exists.
   *
   * @returns The texture or `undefined`.
   */
  demTexture(): GPUTexture | undefined {
    return this.ctx.textures.get(DEM_TEXTURE_ID);
  }

  /**
   * Returns the DEM texture array view and the nearest sampler that terrain draws with. The view is created once per
   * texture object, so equal results mean the same GPU objects.
   *
   * @returns The view and sampler, or `null` before `build()` or after the texture was released.
   */
  demSurface(): { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null {
    const texture = this.demTexture();
    const sampler = this.demSampler;
    if (texture === undefined || sampler === undefined) {
      return null;
    }
    if (this.demView?.texture !== texture) {
      this.demView = { texture, view: texture.createView({ dimension: "2d-array" }) };
      this.demSurfaceObject = null;
    }
    if (this.demSurfaceObject === null || this.demSurfaceObject.sampler !== sampler) {
      this.demSurfaceObject = { view: this.demView.view, sampler };
    }
    return this.demSurfaceObject;
  }

  /**
   * Tells whether every DEM slot has been written.
   *
   * @returns `true` once the fill writes ran.
   */
  isDemReady(): boolean {
    return this.ctx.textures.isReady(DEM_TEXTURE_ID);
  }

  /**
   * Returns the frame buffer object, if it exists.
   *
   * @returns The buffer or `undefined`.
   */
  frameBuffer(): GPUBuffer | undefined {
    return this.ctx.buffers.get(TERRAIN_FRAME_BUFFER_ID);
  }

  /**
   * Sends a frame buffer write directly to the device queue, bypassing the FIFO tile texture upload queue.
   *
   * @param data - Reusable scratch buffer holding header and instance floats.
   * @param floatCount - Number of floats to write from the start of `data`. Defaults to `data.length`.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeFrame(data: Float32Array, floatCount = data.length): boolean {
    const buffer = this.frameBuffer();
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, floatCount * 4);
    return true;
  }

  /**
   * Writes one DEM slot from a transcoded RGBA8 tile. Called from the upload queue.
   *
   * @param texture - The texture object the write was planned for.
   * @param slot - Array layer.
   * @param pixels - RGBA8 pixels of the tile, row by row from the top.
   * @returns `true` when the texture still is the one the write was planned for.
   */
  writeDemSlot(texture: GPUTexture, slot: number, pixels: Uint8Array): boolean {
    if (this.ctx.textures.get(DEM_TEXTURE_ID) !== texture) {
      return false;
    }
    this.ctx.gpu.queue.writeTexture(
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: slot } },
      pixels.buffer,
      { offset: pixels.byteOffset, bytesPerRow: 512 * 4, rowsPerImage: 512 },
      { width: 512, height: 512, depthOrArrayLayers: 1 },
    );
    return true;
  }

  /**
   * Records the terrain draws of the opaque phase, one instanced `uint16` indexed draw per non-empty LOD batch.
   *
   * @param pass - Phase objects. Nothing is recorded without a render pass.
   * @param batches - Non-empty LOD draw batches committed to the frame buffer.
   * @param imagery - The imagery texture object, or `undefined` to use the stand-in.
   */
  encode(pass: LayerPassContext, batches: readonly TerrainLodBatch[], imagery: GPUTexture | undefined): void {
    const renderPass = pass.renderPass;
    const buffer = this.frameBuffer();
    const dem = this.demTexture();
    const indices = this.ctx.buffers.get(GRID_INDEX_BUFFER_ID);
    const vertices = this.ctx.buffers.get(GRID_VERTEX_BUFFER_ID);
    const standIn = this.ctx.textures.get(NO_IMAGERY_TEXTURE_ID);
    const bound = imagery ?? standIn;
    if (
      renderPass === null ||
      batches.length === 0 ||
      buffer === undefined ||
      dem === undefined ||
      indices === undefined ||
      vertices === undefined ||
      bound === undefined ||
      this.pipeline === undefined ||
      this.lodSlices === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroupFor(buffer, dem, bound));
    renderPass.setVertexBuffer(0, vertices);
    renderPass.setIndexBuffer(indices, "uint16");
    for (const batch of batches) {
      if (batch.instanceCount <= 0) {
        continue;
      }
      const slice = this.lodSlices[batch.lod];
      const offset = TERRAIN_HEADER_BYTES + batch.firstInstance * TERRAIN_INSTANCE_BYTES;
      const size = batch.instanceCount * TERRAIN_INSTANCE_BYTES;
      renderPass.setVertexBuffer(1, buffer, offset, size);
      renderPass.drawIndexed(slice.indexCount, batch.instanceCount, slice.firstIndex, 0, 0);
    }
  }

  /**
   * Records the terrain draws of the `"picking"` phase, writing `pickId` into the `r32uint` ID buffer.
   *
   * @param pass - Picking phase objects.
   * @param batches - Non-empty LOD draw batches committed to the frame buffer.
   * @param imagery - The imagery texture object, or `undefined` to use the stand-in.
   * @param pickId - Allocated `uint32` pick ID (`>= 1`).
   */
  encodePick(
    pass: LayerPassContext,
    batches: readonly TerrainLodBatch[],
    imagery: GPUTexture | undefined,
    pickId: number,
  ): void {
    const renderPass = pass.renderPass;
    const buffer = this.frameBuffer();
    const dem = this.demTexture();
    const indices = this.ctx.buffers.get(GRID_INDEX_BUFFER_ID);
    const vertices = this.ctx.buffers.get(GRID_VERTEX_BUFFER_ID);
    const standIn = this.ctx.textures.get(NO_IMAGERY_TEXTURE_ID);
    const bound = imagery ?? standIn;
    if (
      renderPass === null ||
      batches.length === 0 ||
      buffer === undefined ||
      dem === undefined ||
      indices === undefined ||
      vertices === undefined ||
      bound === undefined ||
      this.lodSlices === undefined
    ) {
      return;
    }
    const pickPipeline = this.ensurePickPipeline();
    if (pickPipeline === undefined) {
      return;
    }
    this.pickIdScratch[0] = pickId >>> 0;
    this.ctx.gpu.queue.writeBuffer(buffer, TERRAIN_PICK_ID_OFFSET, this.pickIdScratch.buffer, 0, 4);
    renderPass.setPipeline(pickPipeline);
    renderPass.setBindGroup(0, this.bindGroupFor(buffer, dem, bound));
    renderPass.setVertexBuffer(0, vertices);
    renderPass.setIndexBuffer(indices, "uint16");
    for (const batch of batches) {
      if (batch.instanceCount <= 0) {
        continue;
      }
      const slice = this.lodSlices[batch.lod];
      const offset = TERRAIN_HEADER_BYTES + batch.firstInstance * TERRAIN_INSTANCE_BYTES;
      const size = batch.instanceCount * TERRAIN_INSTANCE_BYTES;
      renderPass.setVertexBuffer(1, buffer, offset, size);
      renderPass.drawIndexed(slice.indexCount, batch.instanceCount, slice.firstIndex, 0, 0);
    }
  }

  /**
   * Lazily creates the `r32uint` picking render pipeline on first picking pass.
   *
   * @returns The picking pipeline, or `undefined` before `build()`.
   */
  private ensurePickPipeline(): GPURenderPipeline | undefined {
    if (this.pickPipeline !== undefined) {
      return this.pickPipeline;
    }
    if (this.shaderModule === undefined || this.layout === undefined) {
      return undefined;
    }
    const gpu = this.ctx.gpu;
    gpu.pushErrorScope("validation");
    this.pickPipeline = gpu.createRenderPipeline({
      label: "terrain-pick-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: {
        module: this.shaderModule,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: GRID_VERTEX_BYTES,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
          },
          {
            arrayStride: TERRAIN_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x4" },
              { shaderLocation: 2, offset: 16, format: "float32x4" },
              { shaderLocation: 3, offset: 32, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: this.shaderModule,
        entryPoint: pickFragmentEntryPoint(),
        targets: pickColorTargets(),
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
      depthStencil: { format: this.ctx.depthFormat, depthWriteEnabled: true, depthCompare: "greater-equal" },
    });
    this.reportValidation();
    return this.pickPipeline;
  }

  /**
   * Returns the bind group for the current objects, building it when one of them changed.
   *
   * @param buffer - Frame buffer.
   * @param dem - DEM texture array.
   * @param imagery - Imagery texture array, or the stand-in.
   * @returns The bind group.
   * @throws {Error} When the layer was not built.
   */
  private bindGroupFor(buffer: GPUBuffer, dem: GPUTexture, imagery: GPUTexture): GPUBindGroup {
    if (this.bindGroup !== undefined && this.bound?.dem === dem && this.bound.imagery === imagery) {
      return this.bindGroup;
    }
    const demSurface = this.demSurface();
    if (
      this.layout === undefined ||
      this.demSampler === undefined ||
      this.imagerySampler === undefined ||
      demSurface === null
    ) {
      throw new Error("terrain bind group requested before build");
    }
    this.bindGroup = this.ctx.gpu.createBindGroup({
      label: "terrain-bind-group",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer, offset: 0, size: UNIFORM_BYTES } },
        { binding: 1, resource: this.demSampler },
        { binding: 2, resource: demSurface.view },
        { binding: 3, resource: this.imagerySampler },
        { binding: 4, resource: imagery.createView({ dimension: "2d-array" }) },
      ],
    });
    this.bound = { dem, imagery };
    return this.bindGroup;
  }

  /**
   * Reports validation errors of the last pipeline creation (logged by the context's device scope handling).
   */
  private reportValidation(): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.ctx.logger.error("terrain.gpu-validation", new Error(error.message), { resource: "terrain-pipeline" });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("terrain.gpu-scope-failed", cause, { resource: "terrain-pipeline" });
      },
    );
  }

  /**
   * Drops the GPU objects this adapter created. Registry entries are removed as well.
   */
  dispose(): void {
    for (const id of [DEM_TEXTURE_ID, NO_IMAGERY_TEXTURE_ID]) {
      this.ctx.textures.release(id);
      this.ctx.registry.remove(id);
    }
    for (const id of [GRID_VERTEX_BUFFER_ID, GRID_INDEX_BUFFER_ID, TERRAIN_FRAME_BUFFER_ID]) {
      this.ctx.buffers.release(id);
      this.ctx.registry.remove(id);
    }
    this.pipeline = undefined;
    this.pickPipeline = undefined;
    this.shaderModule = undefined;
    this.layout = undefined;
    this.demSampler = undefined;
    this.imagerySampler = undefined;
    this.bindGroup = undefined;
    this.bound = undefined;
    this.demView = undefined;
    this.demSurfaceObject = null;
    this.lodSlices = undefined;
  }

  /**
   * Registers a descriptor in its class budget. Called from `build`, so a budget that cannot hold the layer's own
   * resources fails the layer's init instead of drawing without them.
   *
   * @param descriptor - The descriptor to register.
   * @throws {Error} When the budget of the descriptor's class cannot hold it, even after evicting every resource of
   * that class that was not used this frame.
   */
  private register(descriptor: ResourceDescriptor): void {
    if (!this.ctx.registry.register(descriptor)) {
      throw new Error(
        `GPU budget of class ${descriptor.class} cannot hold ${descriptor.id} (${String(descriptor.bytes)} bytes)`,
      );
    }
  }

  /**
   * Marks every resource this adapter owns as used in the current frame, so the registry LRU keeps them.
   *
   * @returns `false` when one of them is no longer registered (it was evicted), so the layer must rebuild its GPU state.
   */
  touchOwned(): boolean {
    let present = true;
    for (const id of [
      DEM_TEXTURE_ID,
      NO_IMAGERY_TEXTURE_ID,
      GRID_VERTEX_BUFFER_ID,
      GRID_INDEX_BUFFER_ID,
      TERRAIN_FRAME_BUFFER_ID,
    ]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }
}
