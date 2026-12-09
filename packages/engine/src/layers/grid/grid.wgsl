// ADT grid: one full-screen pass. Each pixel's ray is intersected with the ground plane (z = 0), and the grid lines are
// drawn in ground coordinates with an anti-aliased edge of constant pixel width. The derivatives come from the
// ground coordinates themselves, so the line width stays constant at any zoom and tilt.

struct Grid {
  inverse_view_projection: mat4x4<f32>,
  // xy: origin modulo the cell size (yards), z: cell size (yards), w: line width (pixels).
  origin_cell: vec4<f32>,
  // Linear RGBA of the lines.
  color: vec4<f32>,
  // Relative world bounds: xy south-west corner, zw north-east corner (yards, relative to the origin).
  bounds: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) near_clip: vec4<f32>,
  @location(1) mid_clip: vec4<f32>,
};

@group(0) @binding(0) var<uniform> grid: Grid;

@vertex
fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
  // One triangle that covers the whole viewport. Unprojecting the homogeneous near and mid ray points at the 3
  // vertices and linearly interpolating the vec4 values avoids 2x mat4 * vec4 multiplies per pixel.
  var corners = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let corner = corners[vertex];
  var out: VertexOutput;
  out.position = vec4<f32>(corner, 0.0, 1.0);
  out.near_clip = grid.inverse_view_projection * vec4<f32>(corner, 1.0, 1.0);
  out.mid_clip = grid.inverse_view_projection * vec4<f32>(corner, 0.5, 1.0);
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  // Reversed-Z: depth 1 is the near plane, 0.5 is a finite point further along the same ray.
  let near = input.near_clip.xyz / input.near_clip.w;
  let mid = input.mid_clip.xyz / input.mid_clip.w;
  let direction = mid - near;

  // Where the ray meets the ground. Computed without branches so the derivatives below are in uniform control flow.
  let parallel = abs(direction.z) < 1e-9;
  let t = -near.z / select(direction.z, 1.0, parallel);
  let ground = near + direction * t;

  // Ground coordinates in cells. fwidth gives the cells covered by one pixel on each axis.
  let cell = grid.origin_cell.z;
  let q = (ground.xy + grid.origin_cell.xy) / cell;
  let footprint = max(fwidth(q), vec2<f32>(1e-6, 1e-6));
  let cells_to_line = abs(fract(q - 0.5) - 0.5);
  let pixels_to_line = cells_to_line / footprint;
  let distance = min(pixels_to_line.x, pixels_to_line.y);

  // Anti-aliased coverage: one pixel wide ramp around the half line width.
  let half_width = grid.origin_cell.w * 0.5;
  let coverage = clamp(half_width + 0.5 - distance, 0.0, 1.0);

  let in_front = select(0.0, 1.0, t >= 0.0 && !parallel);
  let inside = step(grid.bounds.x, ground.x) * step(grid.bounds.y, ground.y)
    * step(ground.x, grid.bounds.z) * step(ground.y, grid.bounds.w);

  let alpha = coverage * in_front * inside * grid.color.a;
  if (alpha <= 0.001) {
    discard;
  }
  return vec4<f32>(grid.color.rgb, alpha);
}
