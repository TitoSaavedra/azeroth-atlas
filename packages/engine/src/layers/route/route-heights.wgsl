// Route height compute shader: computes final displayed Z per route sample in two dispatches
// (base + optional transfer-arc raise, then terminal blend) so blend samples read their neighbour's
// finished height.
//
// The adapter prepends tiles/terrain-surface.wgsl (TerrainTileRecord, height_at, terrain_vertex_z,
// displayed_terrain_z). No second height function is declared here.

const ROUTE_SAMPLE_KIND_MASK: u32 = 3u;
const ROUTE_SAMPLE_KIND_TERRAIN: u32 = 0u;
const ROUTE_SAMPLE_FLAG_BLEND: u32 = 65536u;
const ROUTE_SEGMENT_FLAG_TRANSFER_ARC: u32 = 1024u;

struct RouteFrameUniform {
  // RTC view-projection matrix relative to the route origin.
  view_projection: mat4x4<f32>,
  // x: displayed height scale S (0.55 * tilt, 0 in 2D), y: P11, z: viewport width px, w: viewport height px.
  params: vec4<f32>,
  // xyz: camera eye relative to the route origin (yards), w: 1.0 in flat 2D, 0.0 in 2.5D.
  eye_rtc: vec4<f32>,
  // xy: route origin minus terrain origin (yards), z: drawn terrain tile count, w: route sample count.
  compute_info: vec4<f32>,
  // x: segment count, y: pick base id, z: first stop sample index, w: unused.
  pass_info: vec4<u32>,
  reserved0: vec4<u32>,
  reserved1: vec4<u32>,
  reserved2: vec4<u32>,
  reserved3: vec4<u32>,
  reserved4: vec4<u32>,
  reserved5: vec4<u32>,
  reserved6: vec4<u32>,
  reserved7: vec4<u32>,
};

struct RouteSample {
  xy: vec2<f32>,
  b: f32,
  z_engine: f32,
  arc: f32,
  leg_and_neighbour: u32,
  flags: u32,
  blend_weight: f32,
};

struct RouteSegment {
  first_sample: u32,
  flags: u32,
  arc_length: f32,
  width_px: f32,
};

@group(0) @binding(0) var<uniform> route_frame: RouteFrameUniform;
@group(0) @binding(1) var<storage, read> samples: array<RouteSample>;
@group(0) @binding(2) var<storage, read> segments: array<RouteSegment>;
@group(0) @binding(3) var<storage, read_write> heights: array<f32>;
@group(0) @binding(4) var<storage, read> terrain_tiles: array<TerrainTileRecord>;
@group(0) @binding(5) var dem_sampler: sampler;
@group(0) @binding(6) var dem_tex: texture_2d_array<f32>;

@compute @workgroup_size(64)
fn cs_heights_base(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let sample_count = u32(route_frame.compute_info.w);
  if (idx >= sample_count) {
    return;
  }

  let sample = samples[idx];
  let kind = sample.flags & ROUTE_SAMPLE_KIND_MASK;
  let scale = route_frame.params.x;

  if (kind != ROUTE_SAMPLE_KIND_TERRAIN) {
    heights[idx] = scale * sample.b;
    return;
  }

  let tile_count = u32(route_frame.compute_info.z);
  let xy_terrain = sample.xy + route_frame.compute_info.xy;
  var z = scale * max(sample.z_engine, 0.0);

  for (var i: u32 = 0u; i < tile_count; i = i + 1u) {
    let tile = terrain_tiles[i];
    let r = tile.rect;
    if (
      xy_terrain.x >= r.x &&
      xy_terrain.x <= r.x + r.z &&
      xy_terrain.y >= r.y &&
      xy_terrain.y <= r.y + r.z
    ) {
      z = displayed_terrain_z(dem_tex, dem_sampler, xy_terrain, tile, scale);
      break;
    }
  }

  heights[idx] = z;
}

@compute @workgroup_size(64)
fn cs_heights_arc(@builtin(global_invocation_id) gid: vec3<u32>) {
  let seg_idx = gid.x;
  let seg_count = route_frame.pass_info.x;
  if (seg_idx >= seg_count) {
    return;
  }

  let seg = segments[seg_idx];
  if ((seg.flags & ROUTE_SEGMENT_FLAG_TRANSFER_ARC) == 0u) {
    return;
  }

  let arc_len = seg.arc_length;
  let scale = route_frame.params.x;
  if (scale <= 0.0 || arc_len <= 0.0) {
    return;
  }

  let s0_idx = seg.first_sample;
  let sample = samples[s0_idx];
  let t = clamp(sample.arc / arc_len, 0.0, 1.0);
  let raise = 0.15 * arc_len * 4.0 * t * (1.0 - t);
  heights[s0_idx] = scale * sample.b + raise;
}

@compute @workgroup_size(64)
fn cs_heights_blend(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let sample_count = u32(route_frame.compute_info.w);
  if (idx >= sample_count) {
    return;
  }

  let sample = samples[idx];
  if ((sample.flags & ROUTE_SAMPLE_FLAG_BLEND) == 0u) {
    return;
  }

  let neighbour = (sample.leg_and_neighbour >> 16u) & 0xFFFFu;
  if (neighbour >= sample_count) {
    return;
  }

  let own = heights[idx];
  let neighbour_h = heights[neighbour];
  heights[idx] = mix(neighbour_h, own, sample.blend_weight);
}
