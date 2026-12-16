// Route overlay render shader: screen-space ribbons, rings, lifts, transfer arcs, snap stubs,
// stop markers, x-ray pass for hidden stretches, and leg picking.
//
// The adapter prepends camera/screen-line.wgsl (screen_line_half_width_yd, screen_line_corner,
// screen_line_cap_coverage, screen_line_dash).

const ROUTE_STOP_LEG_INDEX: u32 = 0xFFFFu;
const ROUTE_SAMPLE_FLAG_STOP_MARKER: u32 = 64u;
const ROUTE_SEGMENT_STYLE_MASK: u32 = 0xFFu;
const ROUTE_SEGMENT_FLAG_DASHED: u32 = 256u;
const ROUTE_SEGMENT_FLAG_RING: u32 = 4096u;
const ROUTE_SEGMENT_FLAG_LIFT: u32 = 8192u;
const ROUTE_SEGMENT_FLAG_HOVER_HIGHLIGHT: u32 = 32768u;
const ROUTE_STYLE_SWIM: u32 = 1u;
const ROUTE_STYLE_SNAP_STUB: u32 = 254u;
const ROUTE_STYLE_GENERIC: u32 = 255u;
const ROUTE_STOP_DIAMETER_PX: f32 = 14.0;
const ROUTE_LIFT_RING_DIAMETER_PX: f32 = 14.0;
const ROUTE_PICK_MIN_WIDTH_PX: f32 = 12.0;
const ROUTE_XRAY_ALPHA: f32 = 0.45;
const ROUTE_DASH_PX: f32 = 10.0;
const ROUTE_GAP_PX: f32 = 6.0;

struct RouteFrameUniform {
  view_projection: mat4x4<f32>,
  params: vec4<f32>,
  eye_rtc: vec4<f32>,
  compute_info: vec4<f32>,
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
@group(0) @binding(3) var<storage, read> heights: array<f32>;

struct RouteVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) local_px: vec2<f32>,
  @location(2) seg_info: vec4<f32>,
  @location(3) @interpolate(flat) flags: u32,
  @location(4) @interpolate(flat) pick_id: u32,
};

struct RoutePickDepthOutput {
  @location(0) id: vec4<u32>,
  @location(1) depth: f32,
};

fn route_style_color(style_index: u32) -> vec3<f32> {
  switch (style_index) {
    case 0u: { return vec3<f32>(0.9608, 0.7725, 0.2588); }
    case 1u: { return vec3<f32>(0.2471, 0.6627, 0.9608); }
    case 2u: { return vec3<f32>(1.0000, 0.4784, 0.1020); }
    case 3u: { return vec3<f32>(0.7176, 0.5490, 1.0000); }
    case 4u: { return vec3<f32>(0.1804, 0.7686, 0.7137); }
    case 5u: { return vec3<f32>(0.8902, 0.4196, 0.6824); }
    case 6u: { return vec3<f32>(0.6039, 0.6471, 0.6941); }
    case 7u: { return vec3<f32>(1.0000, 1.0000, 1.0000); }
    case 8u: { return vec3<f32>(0.4863, 1.0000, 0.4196); }
    case 9u: { return vec3<f32>(0.7882, 0.6431, 0.4157); }
    case 10u: { return vec3<f32>(0.3569, 0.8784, 1.0000); }
    case ROUTE_STYLE_SNAP_STUB: { return vec3<f32>(0.6196, 0.6196, 0.6196); }
    default: { return vec3<f32>(0.5020, 0.5020, 0.5020); }
  }
}

fn quad_corner(vertex_index: u32) -> vec2<f32> {
  switch (vertex_index) {
    case 0u: { return vec2<f32>(0.0, -1.0); }
    case 1u: { return vec2<f32>(1.0, -1.0); }
    case 2u: { return vec2<f32>(1.0, 1.0); }
    case 3u: { return vec2<f32>(0.0, -1.0); }
    case 4u: { return vec2<f32>(1.0, 1.0); }
    default: { return vec2<f32>(0.0, 1.0); }
  }
}

fn lift_toward_camera(pos: vec3<f32>, width_px: f32) -> vec4<f32> {
  let raw_clip = route_frame.view_projection * vec4<f32>(pos, 1.0);
  let clip_w = max(raw_clip.w, SCREEN_LINE_NEAR_W);
  let half_width_yd = screen_line_half_width_yd(
    width_px,
    clip_w,
    route_frame.params.y,
    route_frame.params.w,
  );
  let lift_yd = 1.2 * half_width_yd + 0.25;
  let to_eye = route_frame.eye_rtc.xyz - pos;
  let dist = length(to_eye);
  var lifted = pos;
  if (dist > 1e-4) {
    lifted = pos + (to_eye / dist) * lift_yd;
  }
  return route_frame.view_projection * vec4<f32>(lifted, 1.0);
}

fn build_segment_vertex(
  vertex_index: u32,
  instance_index: u32,
  is_flat: bool,
  is_pick: bool,
) -> RouteVertexOutput {
  var out: RouteVertexOutput;
  out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
  out.color = vec4<f32>(0.0);
  out.local_px = vec2<f32>(0.0);
  out.seg_info = vec4<f32>(0.0);
  out.flags = 0u;
  out.pick_id = 0u;

  let seg = segments[instance_index];
  let s0 = samples[seg.first_sample];
  let leg_index = s0.leg_and_neighbour & 0xFFFFu;

  if (is_pick && leg_index == ROUTE_STOP_LEG_INDEX) {
    return out;
  }

  let is_ring = (seg.flags & ROUTE_SEGMENT_FLAG_RING) != 0u;
  let is_lift = (seg.flags & ROUTE_SEGMENT_FLAG_LIFT) != 0u;
  let draw_as_ring = is_ring || (is_flat && is_lift);

  var width_px = seg.width_px;
  if (is_flat && is_lift) {
    width_px = ROUTE_LIFT_RING_DIAMETER_PX;
  }
  if (is_pick) {
    width_px = max(width_px, ROUTE_PICK_MIN_WIDTH_PX);
  }

  let style_index = seg.flags & ROUTE_SEGMENT_STYLE_MASK;
  let is_hover_hl = (seg.flags & ROUTE_SEGMENT_FLAG_HOVER_HIGHLIGHT) != 0u;
  var base_rgb = route_style_color(style_index);
  if (is_hover_hl) {
    base_rgb = vec3<f32>(1.0, 0.3019608, 0.3098039);
  }
  let brightness_q = f32((seg.flags >> 16u) & 0xFu);
  let alpha_q = f32((seg.flags >> 20u) & 0xFu);
  let brightness = 1.0 + (brightness_q / 15.0) * 0.25;
  let alpha = 0.6 + (alpha_q / 15.0) * 0.4;
  out.color = vec4<f32>(min(base_rgb * brightness, vec3<f32>(1.0)), alpha);
  out.flags = seg.flags;
  let drawn_ordinal = (seg.flags >> 24u) & 0xFFu;
  out.pick_id = route_frame.pass_info.y + drawn_ordinal;

  let viewport = route_frame.params.zw;
  let half_viewport = viewport * 0.5;
  let corner = quad_corner(vertex_index);

  if (draw_as_ring) {
    let z0 = select(heights[seg.first_sample], 0.0, is_flat);
    let pos0 = vec3<f32>(s0.xy, z0);
    let clip0 = select(lift_toward_camera(pos0, width_px), route_frame.view_projection * vec4<f32>(pos0, 1.0), is_flat);
    if (clip0.w < SCREEN_LINE_NEAR_W) {
      return out;
    }
    let radius = width_px * 0.5;
    let offset_px = vec2<f32>((corner.x * 2.0 - 1.0) * radius, corner.y * radius);
    out.position = vec4<f32>(clip0.xy + (offset_px / half_viewport) * clip0.w, clip0.z, clip0.w);
    out.local_px = offset_px;
    out.seg_info = vec4<f32>(0.0, radius, 0.0, 1.0);
    return out;
  }

  let s1 = samples[seg.first_sample + 1u];
  let z0 = select(heights[seg.first_sample], 0.0, is_flat);
  let z1 = select(heights[seg.first_sample + 1u], 0.0, is_flat);
  let pos0 = vec3<f32>(s0.xy, z0);
  let pos1 = vec3<f32>(s1.xy, z1);
  let clip0 = select(lift_toward_camera(pos0, width_px), route_frame.view_projection * vec4<f32>(pos0, 1.0), is_flat);
  let clip1 = select(lift_toward_camera(pos1, width_px), route_frame.view_projection * vec4<f32>(pos1, 1.0), is_flat);

  let corner_clip = screen_line_corner(clip0, clip1, corner.x, corner.y, width_px, viewport);
  out.position = corner_clip;

  let p0_ndc = clip0.xy / max(clip0.w, SCREEN_LINE_NEAR_W);
  let p1_ndc = clip1.xy / max(clip1.w, SCREEN_LINE_NEAR_W);
  let seg_len_px = length((p1_ndc - p0_ndc) * half_viewport);
  let half_w = width_px * 0.5;
  let along_px = select(-half_w, seg_len_px + half_w, corner.x > 0.5);
  let across_px = corner.y * half_w;
  let arc_yd = mix(s0.arc, s1.arc, corner.x);
  let px_per_yd = select(1.0, seg_len_px / max(abs(s1.arc - s0.arc), 1e-3), abs(s1.arc - s0.arc) > 1e-3);
  out.local_px = vec2<f32>(along_px, across_px);
  out.seg_info = vec4<f32>(seg_len_px, half_w, arc_yd * px_per_yd, 0.0);
  return out;
}

@vertex
fn vs_visible(@builtin(vertex_index) vertex_index: u32, @builtin(instance_index) instance_index: u32) -> RouteVertexOutput {
  return build_segment_vertex(vertex_index, instance_index, false, false);
}

@vertex
fn vs_xray(@builtin(vertex_index) vertex_index: u32, @builtin(instance_index) instance_index: u32) -> RouteVertexOutput {
  return build_segment_vertex(vertex_index, instance_index, false, false);
}

@vertex
fn vs_flat(@builtin(vertex_index) vertex_index: u32, @builtin(instance_index) instance_index: u32) -> RouteVertexOutput {
  return build_segment_vertex(vertex_index, instance_index, true, false);
}

@vertex
fn vs_pick(@builtin(vertex_index) vertex_index: u32, @builtin(instance_index) instance_index: u32) -> RouteVertexOutput {
  let is_flat = route_frame.eye_rtc.w > 0.5;
  return build_segment_vertex(vertex_index, instance_index, is_flat, true);
}

fn evaluate_segment_coverage(input: RouteVertexOutput, force_dash: bool, solid_ring: bool) -> f32 {
  let is_ring = input.seg_info.w > 0.5;
  let radius = input.seg_info.y;
  if (is_ring) {
    let dist = length(input.local_px);
    if (dist > radius) {
      return 0.0;
    }
    if (!solid_ring && dist < radius * 0.52) {
      return 0.0;
    }
    return 1.0;
  }

  let cap = screen_line_cap_coverage(input.local_px, input.seg_info.x, radius);
  if (cap < 0.5) {
    return 0.0;
  }

  let is_dashed = force_dash || (input.flags & ROUTE_SEGMENT_FLAG_DASHED) != 0u;
  if (is_dashed) {
    if (screen_line_dash(input.seg_info.z, ROUTE_DASH_PX, ROUTE_GAP_PX) < 0.5) {
      return 0.0;
    }
  }

  let style_index = input.flags & ROUTE_SEGMENT_STYLE_MASK;
  if (!force_dash && !solid_ring && style_index == ROUTE_STYLE_SWIM) {
    let wave_offset = sin(input.seg_info.z * 0.35) * (radius * 0.35);
    if (abs(input.local_px.y - wave_offset) > radius * 0.7) {
      return 0.0;
    }
  }

  return 1.0;
}

@fragment
fn fs_visible(input: RouteVertexOutput) -> @location(0) vec4<f32> {
  if (evaluate_segment_coverage(input, false, false) < 0.5) {
    discard;
  }
  return input.color;
}

@fragment
fn fs_xray(input: RouteVertexOutput) -> @location(0) vec4<f32> {
  if (evaluate_segment_coverage(input, true, false) < 0.5) {
    discard;
  }
  return vec4<f32>(input.color.rgb, input.color.a * ROUTE_XRAY_ALPHA);
}

@fragment
fn fs_flat(input: RouteVertexOutput) -> @location(0) vec4<f32> {
  if (evaluate_segment_coverage(input, false, false) < 0.5) {
    discard;
  }
  return input.color;
}

@fragment
fn fs_pick(input: RouteVertexOutput) -> @location(0) vec4<u32> {
  if (evaluate_segment_coverage(input, false, true) < 0.5) {
    discard;
  }
  return vec4<u32>(input.pick_id, 0u, 0u, 0u);
}

@fragment
fn fs_pick_depth(input: RouteVertexOutput) -> RoutePickDepthOutput {
  if (evaluate_segment_coverage(input, false, true) < 0.5) {
    discard;
  }
  var out: RoutePickDepthOutput;
  out.id = vec4<u32>(input.pick_id, 0u, 0u, 0u);
  out.depth = input.position.z;
  return out;
}

@vertex
fn vs_stop(@builtin(vertex_index) vertex_index: u32, @builtin(instance_index) instance_index: u32) -> RouteVertexOutput {
  var out: RouteVertexOutput;
  out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
  out.color = vec4<f32>(1.0, 1.0, 1.0, 1.0);
  out.local_px = vec2<f32>(0.0);
  out.seg_info = vec4<f32>(0.0);
  out.flags = 0u;
  out.pick_id = 0u;

  let sample_idx = route_frame.pass_info.z + instance_index;
  let sample_count = u32(route_frame.compute_info.w);
  if (sample_idx >= sample_count) {
    return out;
  }
  let sample = samples[sample_idx];
  if ((sample.flags & ROUTE_SAMPLE_FLAG_STOP_MARKER) == 0u) {
    return out;
  }

  let is_flat = route_frame.eye_rtc.w > 0.5;
  let z = select(heights[sample_idx], 0.0, is_flat);
  let clip = route_frame.view_projection * vec4<f32>(sample.xy, z, 1.0);
  if (clip.w < SCREEN_LINE_NEAR_W) {
    return out;
  }

  let radius = ROUTE_STOP_DIAMETER_PX * 0.5;
  let corner = quad_corner(vertex_index);
  let offset_px = vec2<f32>((corner.x * 2.0 - 1.0) * radius, corner.y * radius);
  let half_viewport = route_frame.params.zw * 0.5;
  out.position = vec4<f32>(clip.xy + (offset_px / half_viewport) * clip.w, clip.z, clip.w);
  out.local_px = offset_px;
  out.seg_info = vec4<f32>(0.0, radius, 0.0, 1.0);
  return out;
}

@fragment
fn fs_stop(input: RouteVertexOutput) -> @location(0) vec4<f32> {
  let radius = input.seg_info.y;
  let dist = length(input.local_px);
  if (dist > radius) {
    discard;
  }
  if (dist >= radius * 0.65) {
    return vec4<f32>(0.9608, 0.7725, 0.2588, 1.0);
  }
  return vec4<f32>(0.10, 0.13, 0.18, 1.0);
}
