/**
 * GPU adapter for the icons layer: owns the icon atlas texture (reserved in `"icon-atlas"` VRAM class),
 * the uniform and instanced vertex buffers, the render pipeline, and the bind group.
 *
 * Writes a procedural fallback icon atlas immediately via `queue.writeTexture` during `build()` so the texture
 * is fully initialized before its first sample (0 Dawn lazy-clear warnings) and works even when
 * `/tiles/ui/icons/index.json` returns 204.
 */

import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor, TextureDescriptor } from "../../core/resources.js";
import { pickColorTargets, pickFragmentEntryPoint } from "../../tiles/overlay-variants.js";
import {
  FALLBACK_ICON_ATLAS_SIZE,
  ICON_INSTANCE_BYTES,
  ICON_UNIFORM_BYTES,
  MAX_ICON_INSTANCES,
  type IconDirtyRange,
} from "./planner.js";
import shaderSource from "./icons.wgsl?raw";

/** Resource id of the icon atlas texture. */
export const ICONS_ATLAS_TEXTURE_ID = "icons/atlas";

/** Resource id of the icons uniform buffer. */
export const ICONS_UNIFORM_BUFFER_ID = "icons/uniform";

/** Resource id of the icons instanced vertex buffer. */
export const ICONS_INSTANCE_BUFFER_ID = "icons/instances";

/** Resource id of the icons picking uniform buffer (base pick ID). */
export const ICONS_PICK_UNIFORM_BUFFER_ID = "icons/pick-uniform";

/** Byte size of the icons picking uniform buffer (`vec4<u32>`). */
const ICONS_PICK_UNIFORM_BYTES = 16;

/** Total byte size of the pre-allocated instance buffer. */
export const ICONS_INSTANCE_BUFFER_BYTES = MAX_ICON_INSTANCES * ICON_INSTANCE_BYTES;

/**
 * Generates a crisp 64x64 RGBA8 procedural fallback pin badge texture.
 *
 * @param size - Side length in texels.
 * @returns Fully populated RGBA8 byte buffer.
 */
export function buildProceduralFallbackIconRgba(size: number = FALLBACK_ICON_ATLAS_SIZE): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const aa = 2 / size;
  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const outerAlpha = clamp01((0.84 + aa - r) / (2 * aa));
      if (outerAlpha <= 0) {
        continue;
      }
      const inner = clamp01((0.72 + aa - r) / (2 * aa));
      const dot = clamp01((0.24 + aa - r) / (2 * aa));
      let cr = 24 * (1 - inner) + 76 * inner;
      let cg = 28 * (1 - inner) + 154 * inner;
      let cb = 36 * (1 - inner) + 214 * inner;
      cr = cr * (1 - dot) + 250 * dot;
      cg = cg * (1 - dot) + 248 * dot;
      cb = cb * (1 - dot) + 240 * dot;
      const off = (y * size + x) * 4;
      data[off] = Math.round(cr);
      data[off + 1] = Math.round(cg);
      data[off + 2] = Math.round(cb);
      data[off + 3] = Math.round(outerAlpha * 255);
    }
  }
  return data;
}

/**
 * GPU objects of the icons layer.
 */
export class IconsGpu {
  /** Render pipeline. */
  private pipeline: GPURenderPipeline | undefined;
  /** Lazily created picking render pipeline (`r32uint` target). */
  private pickPipeline: GPURenderPipeline | undefined;
  /** Cached shader module reused for the picking pipeline. */
  private shaderModule: GPUShaderModule | undefined;
  /** Bind group layout shared across atlas swaps. */
  private layout: GPUBindGroupLayout | undefined;
  /** Bind group layout for `@group(1)` picking base ID uniform. */
  private pickLayout: GPUBindGroupLayout | undefined;
  /** Bind group for `@group(1)` picking base ID uniform. */
  private pickBindGroup: GPUBindGroup | undefined;
  /** Reusable 16-byte scratch buffer for the picking base ID uniform. */
  private readonly pickUniformScratch = new Uint32Array(4);
  /** Linear sampler for icon sprites. */
  private sampler: GPUSampler | undefined;
  /** Active bind group referencing the current atlas texture. */
  private bindGroup: GPUBindGroup | undefined;

  /**
   * Creates the adapter. Call {@link IconsGpu.build} before use.
   *
   * @param ctx - Render context of the current device.
   */
  constructor(private readonly ctx: LayerContext) {}

  /**
   * Registers VRAM budgets, allocates buffers and fallback atlas texture, writes fallback texels immediately,
   * and builds the render pipeline.
   *
   * @throws {Error} When a VRAM budget rejects a resource or a GPU object is missing after allocation.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const uniformDesc: BufferDescriptor = {
      kind: "buffer",
      id: ICONS_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "icons/uniform",
      version: 0,
      bytes: ICON_UNIFORM_BYTES,
      size: ICON_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(uniformDesc);
    ctx.buffers.allocate(uniformDesc);

    const instanceDesc: BufferDescriptor = {
      kind: "buffer",
      id: ICONS_INSTANCE_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "icons/instances",
      version: 0,
      bytes: ICONS_INSTANCE_BUFFER_BYTES,
      size: ICONS_INSTANCE_BUFFER_BYTES,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    this.register(instanceDesc);
    ctx.buffers.allocate(instanceDesc);

    this.sampler = gpu.createSampler({
      label: "icons-sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.layout = gpu.createBindGroupLayout({
      label: "icons-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });

    const module = gpu.createShaderModule({ label: "icons-shader", code: shaderSource });
    this.shaderModule = module;
    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "icons-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: ICON_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
              { shaderLocation: 3, offset: 48, format: "float32x4" },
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
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });
    this.reportValidation();

    // Immediately allocate and write the procedural fallback atlas via writeTexture (0 lazy-clear warnings).
    const fallbackBytes = buildProceduralFallbackIconRgba(FALLBACK_ICON_ATLAS_SIZE);
    this.uploadAtlasTexture(FALLBACK_ICON_ATLAS_SIZE, FALLBACK_ICON_ATLAS_SIZE, fallbackBytes, 0);
  }

  /**
   * Allocates (or replaces) the `"icons/atlas"` texture in the `"icon-atlas"` VRAM class, writes all RGBA8 texels
   * directly via `queue.writeTexture`, and rebuilds the bind group.
   *
   * @param width - Texture width in texels.
   * @param height - Texture height in texels.
   * @param rgba - Full RGBA8 texel buffer (`width * height * 4` bytes).
   * @param version - Asset version for the registry descriptor.
   * @returns `true` when the texture was registered, written, and bound.
   * @throws {Error} When the `"icon-atlas"` VRAM budget rejects the texture or buffers are missing.
   */
  uploadAtlasTexture(width: number, height: number, rgba: Uint8Array, version: number): boolean {
    const { ctx } = this;
    const bytes = width * height * 4;
    const descriptor: TextureDescriptor = {
      kind: "texture",
      id: ICONS_ATLAS_TEXTURE_ID,
      class: "icon-atlas",
      sourceUrl: "tiles/ui/icons/icons.ktx2",
      version,
      bytes,
      width,
      height,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };

    ctx.textures.release(ICONS_ATLAS_TEXTURE_ID);
    this.register(descriptor);
    const texture = ctx.textures.allocate(descriptor);

    ctx.gpu.queue.writeTexture(
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      rgba.buffer,
      { offset: rgba.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );

    this.rebuildBindGroup(texture);
    return true;
  }

  /**
   * Writes the uniform block directly to the device queue.
   *
   * @param data - Uniform float array ({@link ICON_UNIFORM_BYTES} bytes).
   * @returns `true` when the write ran.
   */
  writeUniform(data: Float32Array): boolean {
    const buffer = this.ctx.buffers.get(ICONS_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, ICON_UNIFORM_BYTES);
    return true;
  }

  /**
   * Uploads only the dirty sub-range of the instance buffer directly via `queue.writeBuffer`.
   *
   * @param data - Full instance scratch array.
   * @param dirty - Contiguous dirty byte range.
   * @returns `true` when the write ran.
   */
  writeInstancesDirty(data: Float32Array, dirty: IconDirtyRange): boolean {
    if (dirty.byteLength <= 0) {
      return false;
    }
    const buffer = this.ctx.buffers.get(ICONS_INSTANCE_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(
      buffer,
      dirty.byteOffset,
      data.buffer,
      data.byteOffset + dirty.byteOffset,
      dirty.byteLength,
    );
    return true;
  }

  /**
   * Records one instanced draw call for all active icon quads in the transparent pass.
   *
   * @param pass - Render pass context.
   * @param instanceCount - Number of active icon instances.
   */
  encode(pass: LayerPassContext, instanceCount: number): void {
    const renderPass = pass.renderPass;
    const instanceBuffer = this.ctx.buffers.get(ICONS_INSTANCE_BUFFER_ID);
    if (
      renderPass === null ||
      instanceCount <= 0 ||
      this.pipeline === undefined ||
      this.bindGroup === undefined ||
      instanceBuffer === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.setVertexBuffer(0, instanceBuffer);
    renderPass.draw(6, instanceCount);
  }

  /**
   * Records one instanced draw call for all active icon quads in the `"picking"` pass, writing sequential
   * `basePickId + instance_index` uint32 IDs into the `r32uint` ID buffer.
   *
   * @param pass - Picking pass context.
   * @param instanceCount - Number of active icon instances.
   * @param basePickId - First allocated uint32 pick ID (`>= 1`).
   */
  encodePick(pass: LayerPassContext, instanceCount: number, basePickId: number): void {
    const renderPass = pass.renderPass;
    const instanceBuffer = this.ctx.buffers.get(ICONS_INSTANCE_BUFFER_ID);
    if (renderPass === null || instanceCount <= 0 || this.bindGroup === undefined || instanceBuffer === undefined) {
      return;
    }
    const pickPipeline = this.ensurePickPipeline();
    const pickBuf = this.ctx.buffers.get(ICONS_PICK_UNIFORM_BUFFER_ID);
    if (pickPipeline === undefined || this.pickBindGroup === undefined || pickBuf === undefined) {
      return;
    }
    this.pickUniformScratch[0] = basePickId >>> 0;
    this.ctx.gpu.queue.writeBuffer(pickBuf, 0, this.pickUniformScratch.buffer, 0, ICONS_PICK_UNIFORM_BYTES);
    renderPass.setPipeline(pickPipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.setBindGroup(1, this.pickBindGroup);
    renderPass.setVertexBuffer(0, instanceBuffer);
    renderPass.draw(6, instanceCount);
  }

  /**
   * Lazily creates the `r32uint` picking pipeline and its 16-byte base-ID uniform buffer on first picking pass.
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
    const { ctx } = this;
    const gpu = ctx.gpu;

    const pickUniformDesc: BufferDescriptor = {
      kind: "buffer",
      id: ICONS_PICK_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "icons/pick-uniform",
      version: 0,
      bytes: ICONS_PICK_UNIFORM_BYTES,
      size: ICONS_PICK_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(pickUniformDesc);
    const pickBuf = ctx.buffers.allocate(pickUniformDesc);

    this.pickLayout = gpu.createBindGroupLayout({
      label: "icons-pick-layout",
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }],
    });
    this.pickBindGroup = gpu.createBindGroup({
      label: "icons-pick-bind-group",
      layout: this.pickLayout,
      entries: [{ binding: 0, resource: { buffer: pickBuf, offset: 0, size: ICONS_PICK_UNIFORM_BYTES } }],
    });

    gpu.pushErrorScope("validation");
    this.pickPipeline = gpu.createRenderPipeline({
      label: "icons-pick-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout, this.pickLayout] }),
      vertex: {
        module: this.shaderModule,
        entryPoint: "vs_pick",
        buffers: [
          {
            arrayStride: ICON_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
              { shaderLocation: 3, offset: 48, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: this.shaderModule,
        entryPoint: pickFragmentEntryPoint(),
        targets: pickColorTargets(),
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });
    this.reportValidation();
    return this.pickPipeline;
  }

  /**
   * Marks every resource owned by this adapter as used in the current frame.
   *
   * @returns `false` if any owned resource was evicted from the registry.
   */
  touchOwned(): boolean {
    let present = true;
    for (const id of [ICONS_ATLAS_TEXTURE_ID, ICONS_UNIFORM_BUFFER_ID, ICONS_INSTANCE_BUFFER_ID]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }

  /**
   * Releases all GPU buffers, textures, and registry entries owned by this adapter.
   */
  dispose(): void {
    this.ctx.textures.release(ICONS_ATLAS_TEXTURE_ID);
    this.ctx.registry.remove(ICONS_ATLAS_TEXTURE_ID);
    this.ctx.buffers.release(ICONS_UNIFORM_BUFFER_ID);
    this.ctx.registry.remove(ICONS_UNIFORM_BUFFER_ID);
    this.ctx.buffers.release(ICONS_INSTANCE_BUFFER_ID);
    this.ctx.registry.remove(ICONS_INSTANCE_BUFFER_ID);
    this.ctx.buffers.release(ICONS_PICK_UNIFORM_BUFFER_ID);
    this.ctx.registry.remove(ICONS_PICK_UNIFORM_BUFFER_ID);
    this.pipeline = undefined;
    this.pickPipeline = undefined;
    this.shaderModule = undefined;
    this.layout = undefined;
    this.pickLayout = undefined;
    this.pickBindGroup = undefined;
    this.sampler = undefined;
    this.bindGroup = undefined;
  }

  /**
   * Rebuilds the bind group against the active atlas texture.
   *
   * @param texture - Active atlas texture.
   * @throws {Error} When required buffers, layout, or sampler are missing.
   */
  private rebuildBindGroup(texture: GPUTexture): void {
    const uniformBuffer = this.ctx.buffers.get(ICONS_UNIFORM_BUFFER_ID);
    if (uniformBuffer === undefined || this.layout === undefined || this.sampler === undefined) {
      throw new Error("icons GPU resources missing while creating bind group");
    }
    this.bindGroup = this.ctx.gpu.createBindGroup({
      label: "icons-bind-group",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, offset: 0, size: ICON_UNIFORM_BYTES } },
        { binding: 1, resource: texture.createView() },
        { binding: 2, resource: this.sampler },
      ],
    });
  }

  /**
   * Registers a descriptor in the registry or throws if the VRAM class budget cannot hold it.
   *
   * @param descriptor - Resource descriptor to register.
   * @throws {Error} When the class budget rejects the resource.
   */
  private register(descriptor: ResourceDescriptor): void {
    if (!this.ctx.registry.register(descriptor)) {
      throw new Error(
        `GPU budget of class ${descriptor.class} cannot hold ${descriptor.id} (${String(descriptor.bytes)} bytes)`,
      );
    }
  }

  /**
   * Pops the validation error scope and logs any GPU validation error.
   */
  private reportValidation(): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.ctx.logger.error("icons.gpu-validation", new Error(error.message), { resource: "icons-pipeline" });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("icons.gpu-scope-failed", cause, { resource: "icons-pipeline" });
      },
    );
  }
}

/**
 * Clamps a number to `[0, 1]`.
 *
 * @param v - Input value.
 * @returns Clamped value.
 */
function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
