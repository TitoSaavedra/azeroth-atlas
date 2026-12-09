// Imagery tiles: instanced quads on the ground plane, sampled from one texture array (one layer per tile slot).
//
// Coordinates are relative to the camera origin (RTC), in yards, so the view-projection matrix is the one the camera
// returns for that origin. Each instance is one tile or one stand-in draw; the quad is generated from the vertex index.

struct Frame {
  view_projection: mat4x4<f32>,
};

struct TileInstance {
  // xy: south-west corner of the footprint relative to the origin, z: edge length in yards, w: unused.
  @location(0) rect: vec4<f32>,
  // xy: UV offset of the footprint inside the source tile, z: UV scale, w: texture-array layer.
  @location(1) uv: vec4<f32>,
  // x: opacity, yzw: unused.
  @location(2) params: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) layer: u32,
  @location(2) alpha: f32,
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var tile_sampler: sampler;
@group(0) @binding(2) var atlas: texture_2d_array<f32>;

@vertex
fn vs_main(@builtin(vertex_index) vertex: u32, tile: TileInstance) -> VertexOutput {
  // Two triangles covering the unit square, counter-clockwise from the south-west corner.
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let corner = corners[vertex];
  let world = tile.rect.xy + corner * tile.rect.z;

  var out: VertexOutput;
  out.position = frame.view_projection * vec4<f32>(world, 0.0, 1.0);
  out.uv = tile.uv.xy + corner * tile.uv.z;
  out.layer = u32(max(tile.uv.w + 0.5, 0.0));
  out.alpha = tile.params.x;
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  // Explicit level 0: only level 0 is resident, and an explicit level keeps the sample out of uniform control flow.
  let texel = textureSampleLevel(atlas, tile_sampler, input.uv, input.layer, 0.0);
  return vec4<f32>(texel.rgb, texel.a * input.alpha);
}
