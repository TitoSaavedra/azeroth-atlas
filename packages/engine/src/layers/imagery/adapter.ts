/**
 * Imagery GPU adapter: the texture array of tile slots, the instance buffer, the pipeline and the one bind group that
 * every tile of a frame shares (map-renderer F7 and M1). It owns no scheduling; the layer decides what to write.
 *
 * Layers may use only `RenderContext` and `LayerPassContext` from `core/`, so the adapter takes the context and never
 * imports the device adapter or another layer.
 */
import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { BufferDescriptor, TextureDescriptor, ResourceDescriptor } from "../../core/resources.js";
import shaderSource from "./imagery.wgsl?raw";

/** Resource id of the texture array. */
export const IMAGERY_TEXTURE_ID = "imagery/atlas";

/** Resource id of the frame buffer (uniform header and instance data). */
export const IMAGERY_BUFFER_ID = "imagery/frame";

/** Bytes reserved at the front of the frame buffer for the view-projection uniform. Instances start after it. */
export const FRAME_HEADER_BYTES = 256;

/** Floats of the frame header that carry the view-projection matrix. */
export const FRAME_HEADER_FLOATS = FRAME_HEADER_BYTES / 4;

/** Bytes of one tile instance: three `vec4<f32>` (rect, uv, params). */
export const INSTANCE_BYTES = 48;

/** Floats of one tile instance. */
export const INSTANCE_FLOATS = INSTANCE_BYTES / 4;

/** Most tile instances one frame may draw. */
export const MAX_IMAGERY_DRAWS = 2048;

/** Bytes of the view-projection uniform. */
const UNIFORM_BYTES = 64;

/**
 * GPU objects of the imagery layer.
 */
export class ImageryGpu {
  /** Render pipeline. */
  private pipeline: GPURenderPipeline | undefined;
  /** Bind group layout shared by every frame. */
  private layout: GPUBindGroupLayout | undefined;
  /** Sampler with trilinear-free filtering: linear, one level. */
  private sampler: GPUSampler | undefined;
  /** Bind group, rebuilt when the texture object changes. */
  private bindGroup: GPUBindGroup | undefined;
  /** Texture object the bind group was built for. */
  private boundTexture: GPUTexture | undefined;
  /** Logger of the layer. */
  private readonly logger: Logger;

  /**
   * Creates the adapter. Call {@link ImageryGpu.build} before use.
   *
   * @param ctx - The layer context of the current device.
   * @param textureFormat - Texture format of the array.
   * @param slotCount - Layers of the texture array.
   * @param textureBytes - VRAM bytes of the whole array (for the registry).
   */
  constructor(
    private readonly ctx: LayerContext,
    private readonly textureFormat: string,
    private readonly slotCount: number,
    private readonly textureBytes: number,
  ) {
    this.logger = ctx.logger;
  }

  /**
   * Bytes of the frame buffer, sized for the largest draw count.
   *
   * @returns The byte size of the imagery frame buffer.
   */
  static get frameBufferBytes(): number {
    return FRAME_HEADER_BYTES + MAX_IMAGERY_DRAWS * INSTANCE_BYTES;
  }

  /**
   * Registers and allocates the texture and the buffer, creates the pipeline and the sampler, and writes every slot
   * once in full so the array may be sampled (map-renderer M1). The fill writes are queued through the pool.
   *
   * @param zeroTile - Zero bytes of one slot, shared by every fill write.
   * @param bytesPerRow - Bytes per row of the slot at level 0.
   * @param blockRows - Rows of the slot at level 0.
   * @throws {Error} When the device rejects a resource; the layer then fails its init.
   */
  build(zeroTile: Uint8Array, bytesPerRow: number, blockRows: number): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const textureDescriptor: TextureDescriptor = {
      kind: "texture",
      id: IMAGERY_TEXTURE_ID,
      class: "imagery",
      sourceUrl: "tiles/world",
      version: 0,
      bytes: this.textureBytes,
      width: 512,
      height: 512,
      layers: this.slotCount,
      mipLevelCount: 1,
      format: this.textureFormat as GPUTextureFormat,
    };
    this.register(textureDescriptor);
    ctx.textures.allocate(textureDescriptor);

    const bufferDescriptor: BufferDescriptor = {
      kind: "buffer",
      id: IMAGERY_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "tiles/world",
      version: 0,
      bytes: ImageryGpu.frameBufferBytes,
      size: ImageryGpu.frameBufferBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    this.register(bufferDescriptor);
    ctx.buffers.allocate(bufferDescriptor);

    for (let slot = 0; slot < this.slotCount; slot += 1) {
      ctx.textures.writeSubresource(IMAGERY_TEXTURE_ID, slot, 0, zeroTile, bytesPerRow, blockRows);
    }

    this.sampler = gpu.createSampler({
      label: "imagery-sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.layout = gpu.createBindGroupLayout({
      label: "imagery-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        },
      ],
    });

    const module = gpu.createShaderModule({ label: "imagery-shader", code: shaderSource });
    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "imagery-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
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
      depthStencil: {
        format: ctx.depthFormat,
        depthWriteEnabled: false,
        depthCompare: "greater-equal",
      },
    });
    this.reportValidation("imagery-pipeline");
    this.logger.debug("imagery.gpu-built", { slots: this.slotCount, bytes: this.textureBytes });
  }

  /**
   * Tells whether every slot of the array has been written, so it may be sampled.
   *
   * @returns `true` once the fill writes have run.
   */
  isTextureReady(): boolean {
    return this.ctx.textures.isReady(IMAGERY_TEXTURE_ID);
  }

  /**
   * Returns the texture array object, if it still exists.
   *
   * @returns The texture or `undefined` after a device loss before re-init.
   */
  texture(): GPUTexture | undefined {
    return this.ctx.textures.get(IMAGERY_TEXTURE_ID);
  }

  /**
   * Returns the frame buffer object, if it still exists.
   *
   * @returns The buffer or `undefined`.
   */
  frameBuffer(): GPUBuffer | undefined {
    return this.ctx.buffers.get(IMAGERY_BUFFER_ID);
  }

  /**
   * Sends a frame buffer write to the device. Called from the upload queue.
   *
   * @param data - Header and instance floats, laid out as the shader expects.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeFrame(data: Float32Array): boolean {
    const buffer = this.frameBuffer();
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength);
    return true;
  }

  /**
   * Records the imagery draws of the opaque phase. One bind group serves every tile of the frame.
   *
   * @param pass - The phase objects. Nothing is recorded when there is no render pass.
   * @param drawCount - Instances written to the frame buffer and committed to the device.
   */
  encode(pass: LayerPassContext, drawCount: number): void {
    const renderPass = pass.renderPass;
    const buffer = this.frameBuffer();
    const texture = this.texture();
    if (
      renderPass === null ||
      drawCount === 0 ||
      buffer === undefined ||
      texture === undefined ||
      this.pipeline === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroupFor(buffer, texture));
    renderPass.setVertexBuffer(0, buffer, FRAME_HEADER_BYTES, drawCount * INSTANCE_BYTES);
    renderPass.draw(6, drawCount);
  }

  /**
   * Returns the bind group for the current buffer and texture, building it when either changed.
   *
   * @param buffer - The frame buffer.
   * @param texture - The texture array.
   * @returns The bind group.
   * @throws {Error} When the layer was not built.
   */
  private bindGroupFor(buffer: GPUBuffer, texture: GPUTexture): GPUBindGroup {
    if (this.bindGroup !== undefined && this.boundTexture === texture) {
      return this.bindGroup;
    }
    if (this.layout === undefined || this.sampler === undefined) {
      throw new Error("imagery bind group requested before build");
    }
    this.bindGroup = this.ctx.gpu.createBindGroup({
      label: "imagery-bind-group",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer, offset: 0, size: UNIFORM_BYTES } },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: texture.createView({ dimension: "2d-array" }) },
      ],
    });
    this.boundTexture = texture;
    return this.bindGroup;
  }

  /**
   * Reports validation errors of the last pipeline creation. The scope pops asynchronously; the error is logged.
   *
   * @param label - Name of the object, recorded with the error.
   */
  private reportValidation(label: string): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.logger.error("imagery.gpu-validation", new Error(error.message), { resource: label });
        }
      },
      (cause: unknown) => {
        this.logger.error("imagery.gpu-scope-failed", cause, { resource: label });
      },
    );
  }

  /**
   * Drops the GPU objects this adapter created. The registry entries are removed by the layer.
   */
  dispose(): void {
    this.ctx.textures.release(IMAGERY_TEXTURE_ID);
    this.ctx.buffers.release(IMAGERY_BUFFER_ID);
    this.ctx.registry.remove(IMAGERY_TEXTURE_ID);
    this.ctx.registry.remove(IMAGERY_BUFFER_ID);
    this.pipeline = undefined;
    this.layout = undefined;
    this.sampler = undefined;
    this.bindGroup = undefined;
    this.boundTexture = undefined;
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
    for (const id of [IMAGERY_TEXTURE_ID, IMAGERY_BUFFER_ID]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }
}
