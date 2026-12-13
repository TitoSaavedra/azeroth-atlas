// Screen-space instanced icon quads drawn in the transparent phase.
// Hover/selection scale weights are tweened on the CPU (150 ms, instant under reducedMotion).
// Pulse animation runs on the GPU clock and is frozen when reducedMotion (viewport_time.w > 0.5).

struct IconsUniform {
  view_projection: mat4x4<f32>,
  // x: viewportWidth, y: viewportHeight, z: timeSeconds, w: reducedMotion (0 or 1).
  viewport_time: vec4<f32>,
  // x: hoverScaleBoost, y: selectedScaleBoost, z: pulseSpeed, w: pulseAmplitude.
  params: vec4<f32>,
};

struct InstanceInput {
  @location(0) rel_pos_size: vec4<f32>,
  @location(1) uv_rect: vec4<f32>,
  @location(2) color: vec4<f32>,
  // x: hoverWeight, y: selectedWeight, z: pulseEnabled (0 or 1), w: anchorY.
  @location(3) state: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
  @location(2) highlight: f32,
};

@group(0) @binding(0) var<uniform> u: IconsUniform;
@group(0) @binding(1) var icon_atlas: texture_2d<f32>;
@group(0) @binding(2) var icon_sampler: sampler;
@group(1) @binding(0) var<uniform> pick_params: vec4<u32>;

struct PickVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) alpha: f32,
  @location(2) @interpolate(flat) pick_id: u32,
};

@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32, inst: InstanceInput) -> VertexOutput {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let corner = corners[vertex_index];

  let clip = u.view_projection * vec4<f32>(inst.rel_pos_size.xyz, 1.0);
  var out: VertexOutput;
  if (clip.w <= 0.0) {
    out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.uv = vec2<f32>(0.0, 0.0);
    out.color = vec4<f32>(0.0);
    out.highlight = 0.0;
    return out;
  }

  let reduced_motion = u.viewport_time.w > 0.5;
  let pulse_wave = select(sin(u.viewport_time.z * u.params.z) * 0.5 + 0.5, 0.0, reduced_motion);
  let pulse_boost = pulse_wave * u.params.w * inst.state.z;
  let scale = 1.0 + inst.state.x * u.params.x + inst.state.y * u.params.y + pulse_boost;

  let size_px = inst.rel_pos_size.w * scale;
  let anchor_y = inst.state.w;
  let offset_px = vec2<f32>((corner.x - 0.5) * size_px, (corner.y - anchor_y) * size_px);

  let ndc_center = clip.xy / clip.w;
  let ndc_offset = vec2<f32>(
    offset_px.x * 2.0 / u.viewport_time.x,
    -offset_px.y * 2.0 / u.viewport_time.y,
  );

  out.position = vec4<f32>(ndc_center + ndc_offset, clamp(clip.z / clip.w, 0.0, 1.0), 1.0);
  out.uv = mix(inst.uv_rect.xy, inst.uv_rect.zw, corner);
  out.color = inst.color;
  out.highlight = clamp(inst.state.x * 0.18 + inst.state.y * 0.28 + pulse_boost, 0.0, 0.5);
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let texel = textureSample(icon_atlas, icon_sampler, input.uv);
  let alpha = texel.a * input.color.a;
  if (alpha <= 0.001) {
    discard;
  }
  let tinted = texel.rgb * input.color.rgb;
  let lit = mix(tinted, vec3<f32>(1.0, 1.0, 1.0), input.highlight);
  return vec4<f32>(lit, alpha);
}

@vertex
fn vs_pick(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32,
  inst: InstanceInput,
) -> PickVertexOutput {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let corner = corners[vertex_index];

  let clip = u.view_projection * vec4<f32>(inst.rel_pos_size.xyz, 1.0);
  var out: PickVertexOutput;
  if (clip.w <= 0.0) {
    out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.uv = vec2<f32>(0.0, 0.0);
    out.alpha = 0.0;
    out.pick_id = 0u;
    return out;
  }

  let reduced_motion = u.viewport_time.w > 0.5;
  let pulse_wave = select(sin(u.viewport_time.z * u.params.z) * 0.5 + 0.5, 0.0, reduced_motion);
  let pulse_boost = pulse_wave * u.params.w * inst.state.z;
  let scale = 1.0 + inst.state.x * u.params.x + inst.state.y * u.params.y + pulse_boost;

  let size_px = inst.rel_pos_size.w * scale;
  let anchor_y = inst.state.w;
  let offset_px = vec2<f32>((corner.x - 0.5) * size_px, (corner.y - anchor_y) * size_px);

  let ndc_center = clip.xy / clip.w;
  let ndc_offset = vec2<f32>(
    offset_px.x * 2.0 / u.viewport_time.x,
    -offset_px.y * 2.0 / u.viewport_time.y,
  );

  out.position = vec4<f32>(ndc_center + ndc_offset, clamp(clip.z / clip.w, 0.0, 1.0), 1.0);
  out.uv = mix(inst.uv_rect.xy, inst.uv_rect.zw, corner);
  out.alpha = inst.color.a;
  out.pick_id = pick_params.x + instance_index;
  return out;
}

@fragment
fn fs_pick(input: PickVertexOutput) -> @location(0) vec4<u32> {
  let texel = textureSample(icon_atlas, icon_sampler, input.uv);
  let alpha = texel.a * input.alpha;
  if (alpha <= 0.001) {
    discard;
  }
  return vec4<u32>(input.pick_id, 0u, 0u, 0u);
}

struct PickDepthOutput {
  @location(0) id: vec4<u32>,
  @location(1) depth: f32,
}

@fragment
fn fs_pick_depth(input: PickVertexOutput) -> PickDepthOutput {
  let texel = textureSample(icon_atlas, icon_sampler, input.uv);
  let alpha = texel.a * input.alpha;
  if (alpha <= 0.001) {
    discard;
  }
  var out: PickDepthOutput;
  out.id = vec4<u32>(input.pick_id, 0u, 0u, 0u);
  out.depth = input.position.z;
  return out;
}
