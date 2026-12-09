/**
 * Loading-chunks GPU adapter: the uniform (matrix and palette), the instance buffer, the pipeline and the bind group of
 * the tile-state overlay. Layers may use only `RenderContext` and `LayerPassContext`, so the adapter takes the context
 * and imports nothing from other layers.
 */
import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor } from "../../core/resources.js";
import { CHUNK_CAPACITY, CHUNK_INSTANCE_BYTES, CHUNK_UNIFORM_BYTES } from "./planner.js";
import shaderSource from "./loading-chunks.wgsl?raw";

/** Resource id of the overlay uniform. */
export const CHUNK_UNIFORM_BUFFER_ID = "loading-chunks/uniform";

/** Resource id of the overlay instance buffer. */
export const CHUNK_INSTANCE_BUFFER_ID = "loading-chunks/instances";

/**
 * GPU objects of the loading-chunks overlay.
 */
export class ChunkGpu {
  /** Render pipeline, built once. */
  private pipeline: GPURenderPipeline | undefined;
  /** Bind group, built once: both buffers keep their objects for the life of the layer. */
  private bindGroup: GPUBindGroup | undefined;

  /**
   * Creates the adapter. Call {@link ChunkGpu.build} before use.
   *
   * @param ctx - The layer context of the current device.
   */
  constructor(private readonly ctx: LayerContext) {}

  /**
   * Registers and allocates the uniform and the instance buffer, and creates the pipeline and the bind group.
   *
   * @throws {Error} When the device rejects a resource.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const uniform: BufferDescriptor = {
      kind: "buffer",
      id: CHUNK_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "loading-chunks/uniform",
      version: 0,
      bytes: CHUNK_UNIFORM_BYTES,
      size: CHUNK_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    const instances: BufferDescriptor = {
      kind: "buffer",
      id: CHUNK_INSTANCE_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "loading-chunks/instances",
      version: 0,
      bytes: CHUNK_CAPACITY * CHUNK_INSTANCE_BYTES,
      size: CHUNK_CAPACITY * CHUNK_INSTANCE_BYTES,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    };
    this.register(uniform);
    ctx.buffers.allocate(uniform);
    this.register(instances);
    ctx.buffers.allocate(instances);

    const layout = gpu.createBindGroupLayout({
      label: "loading-chunks-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const module = gpu.createShaderModule({ label: "loading-chunks-shader", code: shaderSource });

    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "loading-chunks-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: {
        module,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: CHUNK_INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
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
      primitive: { topology: "line-list" },
      depthStencil: { format: ctx.depthFormat, depthWriteEnabled: false, depthCompare: "always" },
    });
    this.reportValidation();

    const uniformBuffer = ctx.buffers.get(CHUNK_UNIFORM_BUFFER_ID);
    if (uniformBuffer === undefined) {
      throw new Error("loading-chunks uniform buffer missing after allocate");
    }
    this.bindGroup = gpu.createBindGroup({
      label: "loading-chunks-bind-group",
      layout,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer, offset: 0, size: CHUNK_UNIFORM_BYTES } }],
    });
  }

  /**
   * Writes the uniform directly to the device queue, bypassing the FIFO tile texture upload queue.
   *
   * @param data - The uniform block.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeUniform(data: Float32Array): boolean {
    const buffer = this.ctx.buffers.get(CHUNK_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, CHUNK_UNIFORM_BYTES);
    return true;
  }

  /**
   * Writes the instance buffer directly to the device queue, bypassing the FIFO tile texture upload queue.
   *
   * @param data - Reusable scratch buffer holding instance floats, four per tile.
   * @param instanceCount - Number of tile instances to upload. Defaults to the full `data` length.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeInstances(data: Float32Array, instanceCount?: number): boolean {
    const buffer = this.ctx.buffers.get(CHUNK_INSTANCE_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    const byteLength = instanceCount === undefined ? data.byteLength : instanceCount * CHUNK_INSTANCE_BYTES;
    if (byteLength === 0) {
      return true;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, byteLength);
    return true;
  }

  /**
   * Records the overlay draw: eight line vertices per tile, drawn in the transparent phase.
   *
   * @param pass - Phase objects. Nothing is recorded without a render pass.
   * @param count - Tiles committed to the instance buffer.
   */
  encode(pass: LayerPassContext, count: number): void {
    const renderPass = pass.renderPass;
    const instances = this.ctx.buffers.get(CHUNK_INSTANCE_BUFFER_ID);
    if (
      renderPass === null ||
      count === 0 ||
      instances === undefined ||
      this.pipeline === undefined ||
      this.bindGroup === undefined
    ) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.setVertexBuffer(0, instances, 0, count * CHUNK_INSTANCE_BYTES);
    renderPass.draw(8, count);
  }

  /**
   * Reports validation errors of the last pipeline creation.
   */
  private reportValidation(): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.ctx.logger.error("loading-chunks.gpu-validation", new Error(error.message), {
            resource: "loading-chunks-pipeline",
          });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("loading-chunks.gpu-scope-failed", cause, { resource: "loading-chunks-pipeline" });
      },
    );
  }

  /**
   * Drops the GPU objects this adapter created. Registry entries are removed as well.
   */
  dispose(): void {
    for (const id of [CHUNK_UNIFORM_BUFFER_ID, CHUNK_INSTANCE_BUFFER_ID]) {
      this.ctx.buffers.release(id);
      this.ctx.registry.remove(id);
    }
    this.pipeline = undefined;
    this.bindGroup = undefined;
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
    for (const id of [CHUNK_UNIFORM_BUFFER_ID, CHUNK_INSTANCE_BUFFER_ID]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }
}
