/**
 * GPU adapter for the MSDF labels layer: owns the glyph atlas texture (reserved in `"glyph-atlas"` VRAM class),
 * the uniform and glyph instance buffers, the MSDF render pipeline, and the bind group.
 *
 * Writes a procedural fallback MSDF glyph texture immediately via `queue.writeTexture` in `build()` so the texture
 * is fully populated before its first sample (0 Dawn lazy-clear warnings).
 */

import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor, TextureDescriptor } from "../../core/resources.js";
import { FALLBACK_GLYPH_ATLAS_SIZE, LABEL_INSTANCE_BYTES, LABEL_UNIFORM_BYTES, MAX_LABEL_GLYPHS } from "./planner.js";
import shaderSource from "./labels.wgsl?raw";

/** Resource id of the MSDF glyph atlas texture. */
export const LABELS_ATLAS_TEXTURE_ID = "labels/atlas";

/** Resource id of the labels uniform buffer. */
export const LABELS_UNIFORM_BUFFER_ID = "labels/uniform";

/** Resource id of the glyph instance vertex buffer. */
export const LABELS_INSTANCE_BUFFER_ID = "labels/instances";

/** Total byte size of the pre-allocated glyph instance buffer. */
export const LABELS_INSTANCE_BUFFER_BYTES = MAX_LABEL_GLYPHS * LABEL_INSTANCE_BYTES;

/**
 * Generates a 64x64 RGBA8 procedural fallback MSDF glyph texture (a crisp rounded stem glyph encoded as a signed
 * distance field across all three RGB channels).
 *
 * @param size - Side length in texels.
 * @returns Fully populated RGBA8 buffer.
 */
export function buildProceduralFallbackMsdfRgba(size: number = FALLBACK_GLYPH_ATLAS_SIZE): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const halfRange = 4 / size;
  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      // Centered vertical bar SDF (positive inside, negative outside).
      const dx = Math.abs(nx - 0.5) - 0.22;
      const dy = Math.abs(ny - 0.5) - 0.34;
      const outDist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
      const inDist = Math.min(Math.max(dx, dy), 0);
      const sd = -(outDist + inDist);
      const encoded = Math.round(clamp01(0.5 + sd / (2 * halfRange)) * 255);
      const off = (y * size + x) * 4;
      data[off] = encoded;
      data[off + 1] = encoded;
      data[off + 2] = encoded;
      data[off + 3] = 255;
    }
  }
  return data;
}

/**
 * GPU objects of the labels layer.
 */
export class LabelsGpu {
  /** Render pipeline. */
  private pipeline: GPURenderPipeline | undefined;
  /** Bind group layout shared across atlas swaps. */
  private layout: GPUBindGroupLayout | undefined;
  /** Linear sampler for MSDF sampling. */
  private sampler: GPUSampler | undefined;
  /** Active bind group referencing the current glyph atlas texture. */
  private bindGroup: GPUBindGroup | undefined;

  /**
   * Creates the adapter. Call {@link LabelsGpu.build} before use.
   *
   * @param ctx - Render context of the current device.
   */
  constructor(private readonly ctx: LayerContext) {}

  /**
   * Registers VRAM budgets, allocates buffers and the fallback glyph atlas texture, writes fallback texels
   * immediately, and creates the MSDF render pipeline.
   *
   * @throws {Error} When a VRAM budget rejects a resource or GPU objects are missing.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const uniformDesc: BufferDescriptor = {
      kind: "buffer",
      id: LABELS_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "labels/uniform",
      version: 0,
      bytes: LABEL_UNIFORM_BYTES,
      size: LABEL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(uniformDesc);
    ctx.buffers.allocate(uniformDesc);

    const instanceDesc: BufferDescriptor = {
      kind: "buffer",
      id: LABELS_INSTANCE_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "labels/instances",
      version: 0,
      bytes: LABELS_INSTANCE_BUFFER_BYTES,
      size: LABELS_INSTANCE_BUFFER_BYTES,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    this.register(instanceDesc);
    ctx.buffers.allocate(instanceDesc);

    this.sampler = gpu.createSampler({
      label: "labels-msdf-sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.layout = gpu.createBindGroupLayout({
      label: "labels-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });

    const module = gpu.createShaderModule({ label: "labels-shader", code: shaderSource });
    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "labels-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: LABEL_INSTANCE_BYTES,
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

    // Immediately populate the procedural fallback MSDF texture via writeTexture (0 lazy-clear warnings).
    const fallbackBytes = buildProceduralFallbackMsdfRgba(FALLBACK_GLYPH_ATLAS_SIZE);
    this.uploadAtlasTexture(FALLBACK_GLYPH_ATLAS_SIZE, FALLBACK_GLYPH_ATLAS_SIZE, fallbackBytes, 0);
  }

  /**
   * Allocates (or replaces) the `"labels/atlas"` texture in the `"glyph-atlas"` VRAM class, writes all RGBA8 texels
   * via `queue.writeTexture`, and rebuilds the bind group.
   *
   * @param width - Texture width in texels.
   * @param height - Texture height in texels.
   * @param rgba - RGBA8 texel buffer (`width * height * 4` bytes).
   * @param version - Asset version for the descriptor.
   * @returns `true` when uploaded and bound.
   * @throws {Error} When the `"glyph-atlas"` VRAM budget rejects the texture or buffers are missing.
   */
  uploadAtlasTexture(width: number, height: number, rgba: Uint8Array, version: number): boolean {
    const { ctx } = this;
    const bytes = width * height * 4;
    const descriptor: TextureDescriptor = {
      kind: "texture",
      id: LABELS_ATLAS_TEXTURE_ID,
      class: "glyph-atlas",
      sourceUrl: "tiles/ui/glyphs/glyphs.png",
      version,
      bytes,
      width,
      height,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    };

    ctx.textures.release(LABELS_ATLAS_TEXTURE_ID);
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
   * @param data - Uniform float array ({@link LABEL_UNIFORM_BYTES} bytes).
   * @returns `true` when the write ran.
   */
  writeUniform(data: Float32Array): boolean {
    const buffer = this.ctx.buffers.get(LABELS_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, LABEL_UNIFORM_BYTES);
    return true;
  }

  /**
   * Uploads the active glyph instance batch directly via `queue.writeBuffer`.
   *
   * @param data - Glyph instance scratch buffer.
   * @param glyphCount - Number of active glyphs to upload.
   * @returns `true` when the write ran.
   */
  writeGlyphs(data: Float32Array, glyphCount: number): boolean {
    if (glyphCount <= 0) {
      return false;
    }
    const buffer = this.ctx.buffers.get(LABELS_INSTANCE_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    const byteLength = glyphCount * LABEL_INSTANCE_BYTES;
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, byteLength);
    return true;
  }

  /**
   * Records one instanced draw call for the entire glyph batch in the transparent pass.
   *
   * @param pass - Render pass context.
   * @param glyphCount - Number of visible glyph instances.
   */
  encode(pass: LayerPassContext, glyphCount: number): void {
    const renderPass = pass.renderPass;
    const instanceBuffer = this.ctx.buffers.get(LABELS_INSTANCE_BUFFER_ID);
    if (
      renderPass === null ||
      glyphCount <= 0 ||
      this.pipeline === undefined ||
      this.bindGroup === undefined ||
      instanceBuffer === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.setVertexBuffer(0, instanceBuffer);
    renderPass.draw(6, glyphCount);
  }

  /**
   * Marks every resource owned by this adapter as used in the current frame.
   *
   * @returns `false` when any resource was evicted.
   */
  touchOwned(): boolean {
    let present = true;
    for (const id of [LABELS_ATLAS_TEXTURE_ID, LABELS_UNIFORM_BUFFER_ID, LABELS_INSTANCE_BUFFER_ID]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }

  /**
   * Releases all GPU objects and registry entries owned by this adapter.
   */
  dispose(): void {
    this.ctx.textures.release(LABELS_ATLAS_TEXTURE_ID);
    this.ctx.registry.remove(LABELS_ATLAS_TEXTURE_ID);
    this.ctx.buffers.release(LABELS_UNIFORM_BUFFER_ID);
    this.ctx.registry.remove(LABELS_UNIFORM_BUFFER_ID);
    this.ctx.buffers.release(LABELS_INSTANCE_BUFFER_ID);
    this.ctx.registry.remove(LABELS_INSTANCE_BUFFER_ID);
    this.pipeline = undefined;
    this.layout = undefined;
    this.sampler = undefined;
    this.bindGroup = undefined;
  }

  /**
   * Rebuilds the bind group against the active glyph atlas texture.
   *
   * @param texture - Active glyph atlas texture.
   * @throws {Error} When required GPU objects are missing.
   */
  private rebuildBindGroup(texture: GPUTexture): void {
    const uniformBuffer = this.ctx.buffers.get(LABELS_UNIFORM_BUFFER_ID);
    if (uniformBuffer === undefined || this.layout === undefined || this.sampler === undefined) {
      throw new Error("labels GPU resources missing while creating bind group");
    }
    this.bindGroup = this.ctx.gpu.createBindGroup({
      label: "labels-bind-group",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, offset: 0, size: LABEL_UNIFORM_BYTES } },
        { binding: 1, resource: texture.createView() },
        { binding: 2, resource: this.sampler },
      ],
    });
  }

  /**
   * Registers a descriptor in the registry or throws if the VRAM class budget rejects it.
   *
   * @param descriptor - Resource descriptor.
   * @throws {Error} When the class budget cannot hold the resource.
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
          this.ctx.logger.error("labels.gpu-validation", new Error(error.message), { resource: "labels-pipeline" });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("labels.gpu-scope-failed", cause, { resource: "labels-pipeline" });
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
