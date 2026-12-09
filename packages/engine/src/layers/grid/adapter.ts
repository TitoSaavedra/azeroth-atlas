/**
 * Grid GPU adapter: the uniform buffer, the bind group, and the full-screen pipeline of the ADT grid. Layers may use
 * only `RenderContext` and `LayerPassContext`, so the adapter takes the context and imports nothing from other layers.
 */
import type { LayerContext, LayerPassContext } from "../../core/layer.js";
import type { BufferDescriptor, ResourceDescriptor } from "../../core/resources.js";
import { GRID_UNIFORM_FLOATS } from "./planner.js";
import shaderSource from "./grid.wgsl?raw";

/** Resource id of the grid uniform buffer. */
export const GRID_UNIFORM_BUFFER_ID = "grid/uniform";

/** Bytes of the uniform block. */
export const GRID_UNIFORM_BYTES = GRID_UNIFORM_FLOATS * 4;

/**
 * GPU objects of the grid layer.
 */
export class GridGpu {
  /** Render pipeline, built once. */
  private pipeline: GPURenderPipeline | undefined;
  /** Bind group, built once: the uniform buffer never changes object. */
  private bindGroup: GPUBindGroup | undefined;

  /**
   * Creates the adapter. Call {@link GridGpu.build} before use.
   *
   * @param ctx - The layer context of the current device.
   */
  constructor(private readonly ctx: LayerContext) {}

  /**
   * Registers and allocates the uniform buffer, and creates the pipeline and the bind group.
   *
   * @throws {Error} When the device rejects a resource.
   */
  build(): void {
    const { ctx } = this;
    const gpu = ctx.gpu;

    const descriptor: BufferDescriptor = {
      kind: "buffer",
      id: GRID_UNIFORM_BUFFER_ID,
      class: "instance-buffer",
      sourceUrl: "grid/uniform",
      version: 0,
      bytes: GRID_UNIFORM_BYTES,
      size: GRID_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    };
    this.register(descriptor);
    ctx.buffers.allocate(descriptor);

    const layout = gpu.createBindGroupLayout({
      label: "grid-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const module = gpu.createShaderModule({ label: "grid-shader", code: shaderSource });

    gpu.pushErrorScope("validation");
    this.pipeline = gpu.createRenderPipeline({
      label: "grid-pipeline",
      layout: gpu.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vs_main" },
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

    const buffer = ctx.buffers.get(GRID_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      throw new Error("grid uniform buffer missing after allocate");
    }
    this.bindGroup = gpu.createBindGroup({
      label: "grid-bind-group",
      layout,
      entries: [{ binding: 0, resource: { buffer, offset: 0, size: GRID_UNIFORM_BYTES } }],
    });
  }

  /**
   * Writes the uniform block directly to the device queue, bypassing the FIFO tile texture upload queue.
   *
   * @param data - The uniform block, {@link GRID_UNIFORM_FLOATS} floats.
   * @returns `true` when the write ran; `false` when the buffer no longer exists.
   */
  writeUniform(data: Float32Array): boolean {
    const buffer = this.ctx.buffers.get(GRID_UNIFORM_BUFFER_ID);
    if (buffer === undefined) {
      return false;
    }
    this.ctx.gpu.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, GRID_UNIFORM_BYTES);
    return true;
  }

  /**
   * Records the full-screen grid pass. Draws only in the transparent phase, after the terrain has written depth.
   *
   * @param pass - Phase objects. Nothing is recorded without a render pass.
   */
  encode(pass: LayerPassContext): void {
    const renderPass = pass.renderPass;
    if (renderPass === null || this.pipeline === undefined || this.bindGroup === undefined) {
      return;
    }
    renderPass.setPipeline(this.pipeline);
    renderPass.setBindGroup(0, this.bindGroup);
    renderPass.draw(3);
  }

  /**
   * Reports validation errors of the last pipeline creation.
   */
  private reportValidation(): void {
    this.ctx.gpu.popErrorScope().then(
      (error: GPUError | null) => {
        if (error !== null) {
          this.ctx.logger.error("grid.gpu-validation", new Error(error.message), { resource: "grid-pipeline" });
        }
      },
      (cause: unknown) => {
        this.ctx.logger.error("grid.gpu-scope-failed", cause, { resource: "grid-pipeline" });
      },
    );
  }

  /**
   * Drops the GPU objects this adapter created. The registry entry is removed as well.
   */
  dispose(): void {
    this.ctx.buffers.release(GRID_UNIFORM_BUFFER_ID);
    this.ctx.registry.remove(GRID_UNIFORM_BUFFER_ID);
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
    for (const id of [GRID_UNIFORM_BUFFER_ID]) {
      if (this.ctx.registry.touch(id) === undefined) {
        present = false;
      }
    }
    return present;
  }
}
