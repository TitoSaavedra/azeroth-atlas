// Screen-space line helpers shared by the route and walkability overlays. Pure functions: no bindings and no entry
// points, so a layer shader prepends this text. Each function is a line for line twin of its mirror in
// screen-line.ts; change both together.

const SCREEN_LINE_NEAR_W: f32 = 1e-4;
const SCREEN_LINE_MIN_SEGMENT_PX: f32 = 1e-6;

// Half the line width in yards: (width_px / 2) * 2 * clip_w / (p11 * viewport_h_px).
fn screen_line_half_width_yd(width_px: f32, clip_w: f32, p11: f32, viewport_h_px: f32) -> f32 {
  return ((width_px / 2.0) * 2.0 * clip_w) / (p11 * viewport_h_px);
}

// Moves the end `behind` (w below the near limit) along the segment to w = SCREEN_LINE_NEAR_W.
fn screen_line_clip_to_near(inside: vec4<f32>, behind: vec4<f32>) -> vec4<f32> {
  let t = (SCREEN_LINE_NEAR_W - behind.w) / (inside.w - behind.w);
  return vec4<f32>(behind.xyz + t * (inside.xyz - behind.xyz), SCREEN_LINE_NEAR_W);
}

// Clip position of corner `end` (0 at p0, 1 at p1) and `side` (-1 or 1) of a segment quad: offset perpendicular to the
// screen direction by side * width_px / 2 pixels and outward along it by width_px / 2 pixels (room for the round cap).
// A segment with both ends behind the near limit returns p0 unchanged (culled).
fn screen_line_corner(
  p0: vec4<f32>,
  p1: vec4<f32>,
  end: f32,
  side: f32,
  width_px: f32,
  viewport_px: vec2<f32>,
) -> vec4<f32> {
  let p0_behind = p0.w < SCREEN_LINE_NEAR_W;
  let p1_behind = p1.w < SCREEN_LINE_NEAR_W;
  if (p0_behind && p1_behind) {
    return p0;
  }
  var a = p0;
  var b = p1;
  if (p0_behind) {
    a = screen_line_clip_to_near(p1, p0);
  }
  if (p1_behind) {
    b = screen_line_clip_to_near(p0, p1);
  }

  let half_viewport = viewport_px / 2.0;
  let delta = (b.xy / b.w - a.xy / a.w) * half_viewport;
  let length_px = length(delta);
  let is_degenerate = length_px < SCREEN_LINE_MIN_SEGMENT_PX;
  var dir = vec2<f32>(1.0, 0.0);
  if (!is_degenerate) {
    dir = delta / length_px;
  }

  let half_width_px = width_px / 2.0;
  var outward = 1.0;
  if (end < 0.5) {
    outward = -1.0;
  }
  let offset = side * half_width_px * vec2<f32>(-dir.y, dir.x) + outward * half_width_px * dir;

  var base = b;
  if (end < 0.5) {
    base = a;
  }
  return vec4<f32>(base.xy + (offset / half_viewport) * base.w, base.z, base.w);
}

// 1 when local_px (x along from p0, y across) lies in the body or within half_width_px of either end point, else 0.
fn screen_line_cap_coverage(local_px: vec2<f32>, length_px: f32, half_width_px: f32) -> f32 {
  let is_in_body = local_px.x >= 0.0 && local_px.x <= length_px && abs(local_px.y) <= half_width_px;
  let distance_to_start = length(local_px);
  let distance_to_end = length(vec2<f32>(local_px.x - length_px, local_px.y));
  let is_in_cap = distance_to_start <= half_width_px || distance_to_end <= half_width_px;
  if (is_in_body || is_in_cap) {
    return 1.0;
  }
  return 0.0;
}

// 1 when arc_px mod (dash_px + gap_px) < dash_px, else 0. arc_px is the cumulative arc length, so the pattern is
// continuous across segments.
fn screen_line_dash(arc_px: f32, dash_px: f32, gap_px: f32) -> f32 {
  let period = dash_px + gap_px;
  let phase = arc_px - period * floor(arc_px / period);
  if (phase < dash_px) {
    return 1.0;
  }
  return 0.0;
}
