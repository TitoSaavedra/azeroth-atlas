/**
 * Water GPU adapter: uniform buffer, 1x1 stand-in and loaded `liquids` (`rgba8unorm`, nearest) and `coast` (`r8unorm`,
 * linear) textures, bind group, and opaque full-screen backdrop pipeline for the opaque phase.
 *
 * Layers may use only `RenderContext` and `LayerPassContext`, so this adapter imports nothing from other layers or
 * `device/`.
 */

import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor, TextureDescriptor } from "../../core/resources.js";
import { WATER_UNIFORM_BYTES } from "./planner.js";
import shaderSource from "./water.wgsl?raw";

/** Resource id of the water uniform buffer. */
export const WATER_UNIFORM_BUFFER_ID = "water/uniform";

/** Resource id of the `liquids.png` RGBA8 texture (`R` category, `GB` river flow). */
export const WATER_LIQUIDS_TEXTURE_ID = "water/liquids";

/** Resource id of the `coast.bin` R8 coastal distance-field texture. */
export const WATER_COAST_TEXTURE_ID = "water/coast";

/** Resource id of the 3D `WLQM` instanced liquid mesh vertex buffer. */
export const WATER_MESH_BUFFER_ID = "water/mesh";

/** Resource id of the 64-byte view-projection uniform buffer for the 3D liquid mesh. */
export const WATER_MESH_VP_BUFFER_ID = "water/mesh-vp";

/** Dedicated nearest (`non-filtering`) sampler descriptor for discrete liquid categories and flow vectors. */
export const LIQUIDS_SAMPLER_DESCRIPTOR: GPUSamplerDescriptor = {
  label: "water-liquids-sampler",
  magFilter: "nearest",
  minFilter: "nearest",
  mipmapFilter: "nearest",
  addressModeU: "clamp-to-edge",
  addressModeV: "clamp-to-edge",
};

/** Linear (`filtering`) sampler descriptor for the smooth R8 coastal distance field. */
export const COAST_SAMPLER_DESCRIPTOR: GPUSamplerDescriptor = {
  label: "water-coast-sampler",
  magFilter: "linear",
  minFilter: "linear",
  mipmapFilter: "nearest",
  addressModeU: "clamp-to-edge",
  addressModeV: "clamp-to-edge",
};

/** 1x1 stand-in `liquids` pixel: ocean (`R = 0`), neutral flow (`G = 128, B = 128`), opaque alpha. */
const STAND_IN_LIQUIDS_PIXEL = new Uint8Array([0, 128, 128, 255]);

/** 1x1 stand-in `coast` pixel: `255` (deep ocean) until `coast.bin` or the world overview alpha fallback loads. */
const STAND_IN_COAST_PIXEL = new Uint8Array([255]);

/**
 * GPU objects of the water layer.
 */
export class WaterGpu {
  /** Render pipeline. */
  private pipeline: GPURenderPipeline | undefined;
  /** Bind group layout. */
  private layout: GPUBindGroupLayout | undefined;
  /** Dedicated nearest sampler for `liquids`. */
  private liquidsSampler: GPUSampler | undefined;
  /** Linear sampler for `coast`. */
  private coastSampler: GPUSampler | undefined;
  /** Cached bind group, rebuilt whenever either texture handle changes. */
  private bindGroup: GPUBindGroup | undefined;
  /** Texture handles currently bound by {@link WaterGpu.bindGroup}. */
  private bound: { readonly liquids: GPUTexture; readonly coast: GPUTexture } | undefined;
  /** Instanced 3D liquid mesh pipeline. */
  private meshPipeline: GPURenderPipeline | undefined;
  /** Bind group for `@group(1)` (`mesh_vp`). */
  private meshVpBindGroup: GPUBindGroup | undefined;
  /** Number of 3D liquid mesh instances currently uploaded. */
  private meshInstanceCount = 0;
  /** Preallocated 4x4 matrix scratch buffer for `renderMesh` uniform uploads. */
  private readonly meshVpScratch = new Float32Array(16);

  /**
   * Creates the adapter. Call {@link WaterGpu.build} before use.
   *
   * @param ctx - The layer context of the current device.
   */
  constructor(private readonly ctx: LayerContext) {}

  /**
   * Registers and allocates the uniform buffer and 1x1 stand-in `liquids` and `coast` textures, initializes both
   * stand-in textures immediately via `queue.writeTexture` (zero Dawn lazy-clear warnings), and creates the pipeline.
   *
   * @throws {Error} When a VRAM class budget cannot hold the layer's resources or the device rejects creation.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const uniformDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: WATER_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "water/uniform",
      version: 0,
      bytes: WATER_UNIFORM_BYTES,
      size: WATER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(uniformDescriptor);
    ctx.buffers.allocate(uniformDescriptor);

    const liquidsDescriptor: TextureDescriptor = {
      kind: "texture",
      id: WATER_LIQUIDS_TEXTURE_ID,
      class: "imagery",
      sourceUrl: "tiles/world/liquids.png",
      version: 0,
      bytes: 4,
      width: 1,
      height: 1,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };
    this.register(liquidsDescriptor);
    const liquidsTexture = ctx.textures.allocate(liquidsDescriptor);
    gpu.queue.writeTexture(
      { texture: liquidsTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      STAND_IN_LIQUIDS_PIXEL.buffer,
      { offset: STAND_IN_LIQUIDS_PIXEL.byteOffset, bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );

    const coastDescriptor: TextureDescriptor = {
      kind: "texture",
      id: WATER_COAST_TEXTURE_ID,
      class: "imagery",
      sourceUrl: "tiles/world/coast.bin",
      version: 0,
      bytes: 1,
      width: 1,
      height: 1,
      layers: 1,
      mipLevelCount: 1,
      format: "r8unorm",
    };
    this.register(coastDescriptor);
    const coastTexture = ctx.textures.allocate(coastDescriptor);
    gpu.queue.writeTexture(
      { texture: coastTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      STAND_IN_COAST_PIXEL.buffer,
      { offset: STAND_IN_COAST_PIXEL.byteOffset, bytesPerRow: 1, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );

    this.liquidsSampler = gpu.createSampler(LIQUIDS_SAMPLER_DESCRIPTOR);
    this.coastSampler = gpu.createSampler(COAST_SAMPLER_DESCRIPTOR);

    this.layout = gpu.createBindGroupLayout({
      label: "water-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "non-filtering" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      ],
    });

    const module = gpu.createShaderModule({ label: "water-shader", code: shaderSource });
    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "water-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module, entryPoint: "vs_main" },
      fragment: {
        module,
        entryPoint: "fs_main",
        targets: [{ format: ctx.canvasFormat }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });
    this.reportValidation();

    const meshVpDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: WATER_MESH_VP_BUFFER_ID,
      class: "imagery",
      version: 0,
      bytes: 64,
      size: 64,
      sourceUrl: "tiles/world/liquid_mesh.bin",
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(meshVpDescriptor);
    const meshVpBuffer = ctx.buffers.allocate(meshVpDescriptor);
    const meshVpLayout = gpu.createBindGroupLayout({
      label: "water-mesh-vp-layout",
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }],
    });
    this.meshVpBindGroup = gpu.createBindGroup({
      label: "water-mesh-vp-bind-group",
      layout: meshVpLayout,
      entries: [{ binding: 0, resource: { buffer: meshVpBuffer, offset: 0, size: 64 } }],
    });
    gpu.pushErrorScope("validation");
    this.meshPipeline = gpu.createRenderPipeline({
      label: "water-mesh-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout, meshVpLayout] }),
      vertex: {
        module,
        entryPoint: "vs_mesh",
        buffers: [
          {
            arrayStride: 32,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "uint32" },
              { shaderLocation: 2, offset: 16, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: "fs_mesh",
        targets: [{ format: ctx.canvasFormat }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: true, depthCompare: "greater-equal" },
    });
    this.reportValidation();
  }

  /**
   * Writes the per-frame uniform scratch buffer directly to the GPU queue, bypassing the FIFO tile upload queue.
   *
   * @param data - Reusable scratch buffer holding {@link WATER_UNIFORM_BYTES} bytes.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeUniform(data: Float32Array): boolean {
    const buffer = this.ctx.buffers.get(WATER_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, WATER_UNIFORM_BYTES);
    return true;
  }

  /**
   * Reserves VRAM, allocates a new `rgba8unorm` `liquids` texture, and uploads its pixels.
   *
   * @param width - Texture width in texels (`> 0`).
   * @param height - Texture height in texels (`> 0`).
   * @param pixels - Interleaved RGBA8 pixels (`width * height * 4` bytes).
   * @param version - Asset version stored in the descriptor.
   * @returns `true` when registered and uploaded; `false` when the VRAM class budget rejected the descriptor.
   */
  uploadLiquids(width: number, height: number, pixels: Uint8Array, version: number): boolean {
    const bytes = width * height * 4;
    const descriptor: TextureDescriptor = {
      kind: "texture",
      id: WATER_LIQUIDS_TEXTURE_ID,
      class: "imagery",
      sourceUrl: "tiles/world/liquids.png",
      version,
      bytes,
      width,
      height,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };
    if (!this.ctx.registry.register(descriptor)) {
      return false;
    }
    const texture = this.ctx.textures.allocate(descriptor);
    this.ctx.gpu.queue.writeTexture(
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      pixels.buffer,
      { offset: pixels.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );
    this.bindGroup = undefined;
    this.bound = undefined;
    return true;
  }

  /**
   * Reserves VRAM, allocates a new `r8unorm` `coast` distance texture, and uploads its distance bytes.
   *
   * @param width - Texture width in texels (`> 0`).
   * @param height - Texture height in texels (`> 0`).
   * @param distances - Row-major `Uint8Array` distance bytes (`width * height` bytes).
   * @param version - Asset version stored in the descriptor.
   * @returns `true` when registered and uploaded; `false` when the VRAM class budget rejected the descriptor.
   */
  uploadCoast(width: number, height: number, distances: Uint8Array, version: number): boolean {
    const bytes = width * height;
    const descriptor: TextureDescriptor = {
      kind: "texture",
      id: WATER_COAST_TEXTURE_ID,
      class: "imagery",
      sourceUrl: "tiles/world/coast.bin",
      version,
      bytes,
      width,
      height,
      layers: 1,
      mipLevelCount: 1,
      format: "r8unorm",
    };
    if (!this.ctx.registry.register(descriptor)) {
      return false;
    }
    const texture = this.ctx.textures.allocate(descriptor);
    this.ctx.gpu.queue.writeTexture(
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      distances.buffer,
      { offset: distances.byteOffset, bytesPerRow: width, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );
    this.bindGroup = undefined;
    this.bound = undefined;
    return true;
  }

  /**
   * Uploads the binary `WLQM` 3D liquid mesh instances into a GPU instance buffer.
   *
   * @param bytes - Complete `WLQM` file bytes (`WLQM` + `count: u32` + `16 * count` bytes).
   * @returns Number of uploaded instances (`0` if empty or invalid).
   */
  uploadMesh(bytes: Uint8Array): number {
    if (bytes.byteLength < 8) {
      return 0;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes[0] !== 0x57 || bytes[1] !== 0x4c || bytes[2] !== 0x51 || bytes[3] !== 0x32) {
      return 0;
    }
    const count = view.getUint32(4, true);
    const payloadBytes = count * 32;
    if (count === 0 || bytes.byteLength !== 8 + payloadBytes) {
      this.meshInstanceCount = 0;
      return 0;
    }
    const descriptor: BufferDescriptor = {
      kind: "buffer",
      id: WATER_MESH_BUFFER_ID,
      class: "imagery",
      version: 1,
      bytes: payloadBytes,
      size: payloadBytes,
      sourceUrl: "tiles/world/liquid_mesh.bin",
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    if (!this.ctx.registry.register(descriptor)) {
      return 0;
    }
    const buffer = this.ctx.buffers.allocate(descriptor);
    this.ctx.gpu.queue.writeBuffer(buffer, 0, bytes.buffer, bytes.byteOffset + 8, payloadBytes);
    this.meshInstanceCount = count;
    return count;
  }

  /**
   * Draws the 3D `MH2O` liquid mesh instances when active.
   *
   * @param pass - Active render pass context.
   * @param viewProjection - 16-float column-major view-projection matrix.
   */
  renderMesh(pass: LayerPassContext, viewProjection: ArrayLike<number>): void {
    const renderPass = pass.renderPass;
    const buffer = this.ctx.buffers.get(WATER_UNIFORM_BUFFER_ID);
    const liquids = this.ctx.textures.get(WATER_LIQUIDS_TEXTURE_ID);
    const coast = this.ctx.textures.get(WATER_COAST_TEXTURE_ID);
    const meshBuffer = this.ctx.buffers.get(WATER_MESH_BUFFER_ID);
    const vpBuffer = this.ctx.buffers.get(WATER_MESH_VP_BUFFER_ID);
    if (
      renderPass === null ||
      this.meshPipeline === undefined ||
      this.meshVpBindGroup === undefined ||
      this.meshInstanceCount === 0 ||
      buffer === undefined ||
      liquids === undefined ||
      coast === undefined ||
      meshBuffer === undefined ||
      vpBuffer === undefined
    ) {
      return;
    }
    for (let i = 0; i < 16; i += 1) {
      this.meshVpScratch[i] = viewProjection[i] ?? 0;
    }
    this.ctx.gpu.queue.writeBuffer(vpBuffer, 0, this.meshVpScratch.buffer, this.meshVpScratch.byteOffset, 64);
    renderPass.setPipeline(this.meshPipeline);
    renderPass.setBindGroup(0, this.bindGroupFor(buffer, liquids, coast));
    renderPass.setBindGroup(1, this.meshVpBindGroup);
    renderPass.setVertexBuffer(0, meshBuffer);
    renderPass.draw(6, this.meshInstanceCount);
  }

  /**
   * Records the full-screen water backdrop draw into the opaque render pass.
   *
   * @param pass - Phase objects. Nothing is recorded without a render pass.
   */
  encode(pass: LayerPassContext): void {
    const renderPass = pass.renderPass;
    const buffer = this.ctx.buffers.get(WATER_UNIFORM_BUFFER_ID);
    const liquids = this.ctx.textures.get(WATER_LIQUIDS_TEXTURE_ID);
    const coast = this.ctx.textures.get(WATER_COAST_TEXTURE_ID);
    if (
      renderPass === null ||
      this.pipeline === undefined ||
      buffer === undefined ||
      liquids === undefined ||
      coast === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroupFor(buffer, liquids, coast));
    renderPass.draw(3);
  }

  /**
   * Marks every GPU resource owned by this adapter as used in the current frame so the registry LRU keeps them.
   *
   * @returns `false` when any owned resource was evicted from the registry.
   */
  touchOwned(): boolean {
    let present = true;
    for (const id of [
      WATER_UNIFORM_BUFFER_ID,
      WATER_LIQUIDS_TEXTURE_ID,
      WATER_COAST_TEXTURE_ID,
      WATER_MESH_VP_BUFFER_ID,
    ]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    if (this.meshInstanceCount > 0 && this.ctx.registry.touch(WATER_MESH_BUFFER_ID) === undefined) {
      present = false;
    }
    return present;
  }

  /**
   * Releases every GPU resource owned by this adapter and removes its registry entries.
   */
  dispose(): void {
    for (const id of [WATER_LIQUIDS_TEXTURE_ID, WATER_COAST_TEXTURE_ID]) {
      this.ctx.textures.release(id);
      this.ctx.registry.remove(id);
    }
    this.ctx.buffers.release(WATER_UNIFORM_BUFFER_ID);
    this.ctx.registry.remove(WATER_UNIFORM_BUFFER_ID);
    this.ctx.buffers.release(WATER_MESH_VP_BUFFER_ID);
    this.ctx.registry.remove(WATER_MESH_VP_BUFFER_ID);
    this.ctx.buffers.release(WATER_MESH_BUFFER_ID);
    this.ctx.registry.remove(WATER_MESH_BUFFER_ID);
    this.meshPipeline = undefined;
    this.meshVpBindGroup = undefined;
    this.meshInstanceCount = 0;
    this.pipeline = undefined;
    this.layout = undefined;
    this.liquidsSampler = undefined;
    this.coastSampler = undefined;
    this.bindGroup = undefined;
    this.bound = undefined;
  }

  /**
   * Returns the cached bind group for the current texture handles, rebuilding it when either texture changed.
   *
   * @param buffer - Water uniform buffer.
   * @param liquids - Current `liquids` texture.
   * @param coast - Current `coast` texture.
   * @returns The active bind group.
   * @throws {Error} When called before {@link WaterGpu.build}.
   */
  private bindGroupFor(buffer: GPUBuffer, liquids: GPUTexture, coast: GPUTexture): GPUBindGroup {
    if (this.bindGroup !== undefined && this.bound?.liquids === liquids && this.bound.coast === coast) {
      return this.bindGroup;
    }
    if (this.layout === undefined || this.liquidsSampler === undefined || this.coastSampler === undefined) {
      throw new Error("water bind group requested before build");
    }
    this.bindGroup = this.ctx.gpu.createBindGroup({
      label: "water-bind-group",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer, offset: 0, size: WATER_UNIFORM_BYTES } },
        { binding: 1, resource: this.liquidsSampler },
        { binding: 2, resource: liquids.createView() },
        { binding: 3, resource: this.coastSampler },
        { binding: 4, resource: coast.createView() },
      ],
    });
    this.bound = { liquids, coast };
    return this.bindGroup;
  }

  /**
   * Registers a descriptor in its VRAM class budget, throwing if the budget cannot hold it.
   *
   * @param descriptor - Resource descriptor to register.
   * @throws {Error} When the registry rejects the descriptor.
   */
  private register(descriptor: ResourceDescriptor): void {
    if (!this.ctx.registry.register(descriptor)) {
      throw new Error(
        `GPU budget of class ${descriptor.class} cannot hold ${descriptor.id} (${String(descriptor.bytes)} bytes)`,
      );
    }
  }

  /**
   * Pops the GPU validation error scope from pipeline creation and logs any error.
   */
  private reportValidation(): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.ctx.logger.error("water.gpu-validation", new Error(error.message), { resource: "water-pipeline" });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("water.gpu-scope-failed", cause, { resource: "water-pipeline" });
      },
    );
  }
}
