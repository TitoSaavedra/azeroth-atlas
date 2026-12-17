// Walkability overlay shader: raster drape on displayed terrain, WWLK surface triangles, and off-mesh link arcs.
//
// The adapter prepends tiles/terrain-surface.wgsl (TerrainTileRecord, height_at, terrain_vertex_z,
// displayed_terrain_z) and camera/screen-line.wgsl (screen_line_corner, screen_line_cap_coverage, screen_line_dash).

const WALK_TILE_YD: f32 = 533.3333333333334;
const WALK_INV_TILE_YD: f32 = 0.001875;
const WALK_LOOKUP_NOT_RESIDENT: u32 = 0xFFFFu;
const WALK_LOOKUP_NO_DATA: u32 = 0xFFFEu;
const WALK_STYLE_LINK_INDEX: u32 = 30u;
const WALK_STYLE_NO_DATA_INDEX: u32 = 31u;
const WALK_SURFACE_RAY_LIFT_YD: f32 = 0.25;
const WALK_LINK_ARC_HEIGHT_RATIO: f32 = 0.15;
const WALK_LINK_ARC_SEGMENTS: u32 = 8u;
const WALK_LINK_WIDTH_PX: f32 = 3.0;
const WALK_LINK_DISC_DIAMETER_PX: f32 = 8.0;

struct WalkClassStyle {
  // rgb: colour in 0..1, a: base opacity.
  color: vec4<f32>,
  // x: pattern id (WALK_PATTERN_IDS), yzw: unused.
  params: vec4<f32>,
};

struct WalkFrameUniform {
  view_projection: mat4x4<f32>,
  // x: vertical exaggeration (0.55), y: tilt factor (0..1), z: skirt depth (yd), w: drape lift (0 or 0.02 yd).
  params: vec4<f32>,
  // xy: RTC origin divided by TILE_YD (computed in f64 on CPU), zw: viewport width and height in pixels.
  origin_and_viewport: vec4<f32>,
  // xyz: camera eye in RTC yards, w: 1.0 in flat 2D mode, 0.0 in 2.5D.
  eye_rtc: vec4<f32>,
  styles: array<WalkClassStyle, 32>,
};

struct WalkLinkInstance {
  // xyz: end A in RTC yards, w: horizontal length in yards.
  end_a: vec4<f32>,
  // xyz: end B in RTC yards, w: bidirectional flag (1 or 0).
  end_b: vec4<f32>,
};

@group(0) @binding(0) var<uniform> walk_frame: WalkFrameUniform;
@group(0) @binding(1) var dem_sampler: sampler;
@group(0) @binding(2) var dem_tex: texture_2d_array<f32>;
@group(0) @binding(3) var cell_lookup: texture_2d<u32>;
@group(0) @binding(4) var class_array: texture_2d_array<u32>;

@group(1) @binding(0) var<storage, read> cell_origins: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read> link_instances: array<WalkLinkInstance>;

struct DrapeSample {
  color: vec4<f32>,
  class_code: u32,
};

// Procedural fill pattern alpha multiplier (0.25..1.0) in screen pixel space for WALK_PATTERN_IDS 0..8.
fn walk_pattern_alpha(pattern_id: u32, frag_xy: vec2<f32>) -> f32 {
  if (pattern_id == 0u || pattern_id == 7u) {
    return 1.0;
  }
  if (pattern_id == 1u) {
    let wave = sin(frag_xy.x * 0.45) * 2.5;
    let band = fract((frag_xy.y + wave) * 0.125);
    return select(0.35, 1.0, band < 0.4);
  }
  if (pattern_id == 2u) {
    let band = fract((frag_xy.x + frag_xy.y) * 0.125);
    return select(0.35, 1.0, band < 0.35);
  }
  if (pattern_id == 3u) {
    let band = fract((frag_xy.x - frag_xy.y) * 0.125);
    return select(0.35, 1.0, band < 0.35);
  }
  if (pattern_id == 4u) {
    let a = fract((frag_xy.x + frag_xy.y) * 0.125) < 0.3;
    let b = fract((frag_xy.x - frag_xy.y) * 0.125) < 0.3;
    return select(0.3, 1.0, a || b);
  }
  if (pattern_id == 5u) {
    let cell = fract(frag_xy * 0.125) - vec2<f32>(0.5, 0.5);
    return select(0.3, 1.0, length(cell) < 0.25);
  }
  if (pattern_id == 6u) {
    let cell = fract(frag_xy * 0.1);
    let on_edge = cell.x < 0.2 || cell.y < 0.2;
    return select(0.3, 1.0, on_edge);
  }
  // pattern_id == 8u: noDataHatch
  let band = fract((frag_xy.x + frag_xy.y) * 0.1);
  return select(0.25, 1.0, band < 0.4);
}

// --- Pass 1: Raster drape on displayed terrain ---

struct DrapeGridVertex {
  @location(0) grid: vec3<f32>,
};

struct DrapeTileInstance {
  @location(1) rect: vec4<f32>,
  @location(2) dem: vec4<f32>,
  @location(3) img: vec4<f32>,
};

struct DrapeVertexOutput {
  @builtin(position) @invariant position: vec4<f32>,
  @location(0) world_rtc: vec2<f32>,
  @location(1) skirt: f32,
};

@vertex
fn vs_drape(vertex: DrapeGridVertex, tile: DrapeTileInstance) -> DrapeVertexOutput {
  let scale = walk_frame.params.x * walk_frame.params.y;
  let size = tile.rect.z;
  let local = vertex.grid.xy;
  let record = TerrainTileRecord(tile.rect, tile.dem, tile.img);
  let z = terrain_vertex_z(dem_tex, dem_sampler, vertex.grid, record, scale, walk_frame.params.z);

  let world = tile.rect.xy + local * size;
  var pos = vec3<f32>(world, z);
  if (walk_frame.params.w > 0.0) {
    let delta = walk_frame.eye_rtc.xyz - pos;
    let dist = length(delta);
    if (dist > 1e-4) {
      pos = pos + (delta / dist) * walk_frame.params.w;
    }
  }

  var out: DrapeVertexOutput;
  out.position = walk_frame.view_projection * vec4<f32>(pos, 1.0);
  out.world_rtc = world;
  out.skirt = vertex.grid.z;
  return out;
}

fn evaluate_drape(input: DrapeVertexOutput) -> DrapeSample {
  var out: DrapeSample;
  out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  out.class_code = 0u;
  if (input.skirt > 0.001) {
    return out;
  }
  let cell_f = walk_frame.origin_and_viewport.xy + input.world_rtc * WALK_INV_TILE_YD;
  if (cell_f.x < 0.0 || cell_f.y < 0.0 || cell_f.x >= 128.0 || cell_f.y >= 128.0) {
    return out;
  }
  let wx = i32(floor(cell_f.x));
  let wy = i32(floor(cell_f.y));
  let slot = textureLoad(cell_lookup, vec2<i32>(wx, wy), 0).r;
  if (slot == WALK_LOOKUP_NOT_RESIDENT) {
    return out;
  }
  var cls: u32 = WALK_STYLE_NO_DATA_INDEX;
  if (slot != WALK_LOOKUP_NO_DATA) {
    let frac = fract(cell_f);
    let tx = clamp(i32(floor(frac.x * 512.0)), 0, 511);
    let ty = clamp(i32(floor(frac.y * 512.0)), 0, 511);
    cls = textureLoad(class_array, vec2<i32>(tx, ty), i32(slot), 0).r;
    if (cls == 0u) {
      return out;
    }
  }
  let style = walk_frame.styles[min(cls, 31u)];
  let pat = walk_pattern_alpha(u32(round(style.params.x)), input.position.xy);
  out.color = vec4<f32>(style.color.rgb, style.color.a * pat);
  out.class_code = cls;
  return out;
}

@fragment
fn fs_drape(input: DrapeVertexOutput) -> @location(0) vec4<f32> {
  let evaluated = evaluate_drape(input);
  if (evaluated.color.a <= 0.001) {
    discard;
  }
  return evaluated.color;
}

@fragment
fn fs_drape_debug(input: DrapeVertexOutput) -> @location(0) u32 {
  if (input.skirt > 0.001) {
    discard;
  }
  let evaluated = evaluate_drape(input);
  return evaluated.class_code;
}

// --- Pass 2: WWLK surface triangles (decks, floors, tunnels, doodads, M2s) ---

struct SurfaceVertex {
  // xy: cell-relative yards, z: baked height B, w: area class id.
  @location(0) pos_and_class: vec4<f32>,
};

struct SurfaceVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) @interpolate(flat) class_id: u32,
};

@vertex
fn vs_surface(vertex: SurfaceVertex, @builtin(instance_index) cell_idx: u32) -> SurfaceVertexOutput {
  let scale = walk_frame.params.x * walk_frame.params.y;
  let cell_origin = cell_origins[cell_idx].xy;
  let world = cell_origin + vertex.pos_and_class.xy;
  let z = vertex.pos_and_class.z * scale;
  var pos = vec3<f32>(world, z);
  if (walk_frame.eye_rtc.w < 0.5) {
    let delta = walk_frame.eye_rtc.xyz - pos;
    let dist = length(delta);
    if (dist > 1e-4) {
      pos = pos + (delta / dist) * WALK_SURFACE_RAY_LIFT_YD;
    }
  }
  var out: SurfaceVertexOutput;
  out.position = walk_frame.view_projection * vec4<f32>(pos, 1.0);
  out.class_id = u32(round(vertex.pos_and_class.w));
  return out;
}

@fragment
fn fs_surface(input: SurfaceVertexOutput) -> @location(0) vec4<f32> {
  if (input.class_id == 0u) {
    discard;
  }
  let style = walk_frame.styles[min(input.class_id, 31u)];
  let pat = walk_pattern_alpha(u32(round(style.params.x)), input.position.xy);
  let alpha = style.color.a * pat;
  if (alpha <= 0.001) {
    discard;
  }
  return vec4<f32>(style.color.rgb, alpha);
}

@fragment
fn fs_surface_debug(input: SurfaceVertexOutput) -> @location(0) u32 {
  if (input.class_id == 0u) {
    discard;
  }
  let style = walk_frame.styles[min(input.class_id, 31u)];
  let pat = walk_pattern_alpha(u32(round(style.params.x)), input.position.xy);
  let alpha = style.color.a * pat;
  if (alpha <= 0.001) {
    discard;
  }
  return input.class_id;
}

// --- Pass 3: Off-mesh links (screen-space parabolic arcs + 8 px end discs) ---

struct LinkVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) local_px: vec2<f32>,
  @location(1) @interpolate(flat) length_px: f32,
  @location(2) @interpolate(flat) half_width_px: f32,
};

fn link_arc_point(inst: WalkLinkInstance, t: f32, scale: f32) -> vec3<f32> {
  let xy = mix(inst.end_a.xy, inst.end_b.xy, t);
  let base_z = mix(inst.end_a.z, inst.end_b.z, t) * scale;
  let arc_lift = 4.0 * t * (1.0 - t) * WALK_LINK_ARC_HEIGHT_RATIO * inst.end_a.w;
  return vec3<f32>(xy, base_z + arc_lift);
}

// Draws 8 arc segments (6 vertices each = 48) plus 2 end discs (6 vertices each = 12) = 60 vertices per link instance.
@vertex
fn vs_link(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> LinkVertexOutput {
  let inst = link_instances[iid];
  let scale = walk_frame.params.x * walk_frame.params.y;
  let viewport_px = walk_frame.origin_and_viewport.zw;
  let quad_idx = vid / 6u;
  let corner_idx = vid % 6u;

  var end = 0.0;
  var side = -1.0;
  if (corner_idx == 1u) {
    end = 0.0;
    side = 1.0;
  } else if (corner_idx == 2u || corner_idx == 3u) {
    end = 1.0;
    side = -1.0;
  } else if (corner_idx == 4u) {
    end = 0.0;
    side = 1.0;
  } else if (corner_idx == 5u) {
    end = 1.0;
    side = 1.0;
  }

  var p0_world: vec3<f32>;
  var p1_world: vec3<f32>;
  var width_px = WALK_LINK_WIDTH_PX;

  if (quad_idx < WALK_LINK_ARC_SEGMENTS) {
    let t0 = f32(quad_idx) / f32(WALK_LINK_ARC_SEGMENTS);
    let t1 = f32(quad_idx + 1u) / f32(WALK_LINK_ARC_SEGMENTS);
    p0_world = link_arc_point(inst, t0, scale);
    p1_world = link_arc_point(inst, t1, scale);
  } else {
    let is_end_b = quad_idx > WALK_LINK_ARC_SEGMENTS;
    let pt = select(link_arc_point(inst, 0.0, scale), link_arc_point(inst, 1.0, scale), is_end_b);
    p0_world = pt;
    p1_world = pt;
    width_px = WALK_LINK_DISC_DIAMETER_PX;
  }

  let p0 = walk_frame.view_projection * vec4<f32>(p0_world, 1.0);
  let p1 = walk_frame.view_projection * vec4<f32>(p1_world, 1.0);
  let clip = screen_line_corner(p0, p1, end, side, width_px, viewport_px);

  let half_viewport = viewport_px * 0.5;
  let delta_px = (p1.xy / max(p1.w, 1e-4) - p0.xy / max(p0.w, 1e-4)) * half_viewport;
  let seg_len_px = length(delta_px);
  let half_w = width_px * 0.5;
  let local_x = select(-half_w, seg_len_px + half_w, end >= 0.5);
  let local_y = side * half_w;

  var out: LinkVertexOutput;
  out.position = clip;
  out.local_px = vec2<f32>(local_x, local_y);
  out.length_px = seg_len_px;
  out.half_width_px = half_w;
  return out;
}

@fragment
fn fs_link(input: LinkVertexOutput) -> @location(0) vec4<f32> {
  let cov = screen_line_cap_coverage(input.local_px, input.length_px, input.half_width_px);
  if (cov <= 0.0) {
    discard;
  }
  let style = walk_frame.styles[WALK_STYLE_LINK_INDEX];
  return vec4<f32>(style.color.rgb, style.color.a * cov);
}
