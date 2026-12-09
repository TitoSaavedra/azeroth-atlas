// Loading-chunks overlay: each tile is an outline of four edges drawn as a line list, eight vertices per instance.
// Instances are relative to the origin the layer packed them with; the uniform carries the camera matrix for that same
// origin, so no per-frame repacking is needed.

struct Overlay {
  view_projection: mat4x4<f32>,
  // One RGBA colour per state, indexed by the state index of the instance.
  colors: array<vec4<f32>, 5>,
};

struct TileInstance {
  // xy: south-west corner relative to the origin (yards), z: edge length (yards), w: state index.
  @location(0) rect: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) @interpolate(flat) state: u32,
};

@group(0) @binding(0) var<uniform> overlay: Overlay;

/// Corners of the outline in unit square coordinates, two per edge: the four edges of the square, in order.
const EDGE_CORNERS = array<vec2<f32>, 8>(
  vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
  vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
  vec2<f32>(0.0, 1.0), vec2<f32>(0.0, 0.0),
);

@vertex
fn vs_main(@builtin(vertex_index) vertex: u32, tile: TileInstance) -> VertexOutput {
  let corner = EDGE_CORNERS[vertex % 8u];
  let world = tile.rect.xy + corner * tile.rect.z;
  var out: VertexOutput;
  out.position = overlay.view_projection * vec4<f32>(world, 0.0, 1.0);
  out.state = u32(round(tile.rect.w));
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  return overlay.colors[input.state];
}
