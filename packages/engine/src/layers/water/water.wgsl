// Water: full-view RTC ground-plane backdrop pass in the opaque phase.
//
// Each pixel's ray is intersected with the ground plane (z = 0) using the inverse view-projection matrix. World
// coordinates are mapped to the 128 x 128 ADT grid so ocean swells, shoreline surf, The Maelstrom vortex, and all 7
// liquid categories stay anchored to world space without seams at any zoom, pan, rotation, or tilt.

struct WaterUniform {
  inverse_view_projection: mat4x4<f32>,
  // xy: camera origin in yards, z: world extent in yards, w: world cells per axis (128).
  origin_world: vec4<f32>,
  // x: shader time in seconds (0 when frozen), y: detail (0 calm, 1 full), z: camera zoom, w: has_coast (0 or 1).
  time_params: vec4<f32>,
  // xy: Maelstrom centre in ADTs, z: Maelstrom radius in ADTs, w: liquids texture width in texels.
  maelstrom: vec4<f32>,
  // x: continent silhouette outline strength (0..1, active below zoom 5.5), y: outline max zoom, zw: unused.
  outline: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) near_clip: vec4<f32>,
  @location(1) mid_clip: vec4<f32>,
};

@group(0) @binding(0) var<uniform> water: WaterUniform;
@group(0) @binding(1) var liquids_sampler: sampler;
@group(0) @binding(2) var liquids_tex: texture_2d<f32>;
@group(0) @binding(3) var coast_sampler: sampler;
@group(0) @binding(4) var coast_tex: texture_2d<f32>;

const OCTAVE_ROT: mat2x2<f32> = mat2x2<f32>(0.80, -0.60, 0.60, 0.80);

fn hash2(p_in: vec2<f32>) -> f32 {
  var p = fract(p_in * vec2<f32>(123.34, 456.21));
  p = p + dot(p, p + vec2<f32>(45.32, 45.32));
  return fract(p.x * p.y);
}

fn value_noise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (vec2<f32>(3.0, 3.0) - 2.0 * f);
  let a = hash2(i);
  let b = hash2(i + vec2<f32>(1.0, 0.0));
  let c = hash2(i + vec2<f32>(0.0, 1.0));
  let d = hash2(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

fn fbm(p_in: vec2<f32>) -> f32 {
  var p = p_in;
  var sum = 0.0;
  var amplitude = 0.5;
  for (var i: i32 = 0; i < 4; i = i + 1) {
    sum = sum + amplitude * value_noise(p);
    p = OCTAVE_ROT * p * 2.02 + vec2<f32>(17.1, 31.7);
    amplitude = amplitude * 0.5;
  }
  return sum / 0.9375;
}

fn decode_river_dir(gb: vec2<f32>) -> vec2<f32> {
  let raw_flow = gb * 2.0 - vec2<f32>(1.0, 1.0);
  let flow_len = length(raw_flow);
  if (flow_len > 0.05) {
    return raw_flow / flow_len;
  }
  return vec2<f32>(0.0, 1.0);
}

fn eval_liquid(
  cat: f32,
  river_dir: vec2<f32>,
  v_world: vec2<f32>,
  coast_dist: f32,
  rel: vec2<f32>,
  dist: f32,
  nr: f32,
) -> vec3<f32> {
  let u_time = water.time_params.x;
  let u_detail = water.time_params.y;
  var colour = vec3<f32>(0.10, 0.27, 0.35);

  if (cat < 0.08) {
    // Ocean (0): bathymetry, breaking beach surf, and The Maelstrom vortex.
    var swirl_warp = vec2<f32>(0.0, 0.0);
    if (nr < 1.0 && dist > 1e-5) {
      let dir = rel / dist;
      let tangent = vec2<f32>(-dir.y, dir.x);
      let drag = smoothstep(1.0, 0.12, nr);
      swirl_warp = (tangent * 1.4 - dir * 0.8) * drag;
    }

    let w = v_world + swirl_warp;
    let warp = vec2<f32>(
      fbm(w * 0.35 + vec2<f32>(u_time * 0.04, -u_time * 0.03)),
      fbm(w * 0.35 + vec2<f32>(-u_time * 0.03, u_time * 0.04) + vec2<f32>(5.2, 5.2)),
    );
    let swell = fbm(w * 0.55 + warp * 1.15 + vec2<f32>(u_time * 0.06, u_time * 0.02));
    let detail = fbm(w * 2.4 - warp * 0.6 + vec2<f32>(-u_time * 0.08, u_time * 0.05));

    let depth = clamp(coast_dist + (swell - 0.5) * 0.10, 0.0, 1.0);
    let shallows = vec3<f32>(0.282, 0.667, 0.690);
    let shelf = vec3<f32>(0.200, 0.427, 0.486);
    let abyss = vec3<f32>(0.10, 0.27, 0.35);

    colour = mix(shallows, shelf, smoothstep(0.0, 0.22, depth));
    colour = mix(colour, abyss, smoothstep(0.18, 0.78, depth));
    colour = colour * (0.90 + 0.16 * swell + 0.06 * detail);
    colour = colour + vec3<f32>(0.60, 0.80, 0.88) * (smoothstep(0.68, 0.92, detail) * 0.045 * u_detail);

    // Rolling shoreline surf and foam breaking toward every beach.
    if (coast_dist > 0.001 && coast_dist < 0.085) {
      let land_mask = smoothstep(0.001, 0.006, coast_dist);
      let wave_zone = smoothstep(0.085, 0.012, coast_dist) * land_mask;
      let wave_noise = fbm(v_world * 3.4 + vec2<f32>(u_time * 0.14, -u_time * 0.11));
      let surf_phase = coast_dist * 120.0 + u_time * 1.45 + wave_noise * 3.2;
      let surf_wave = smoothstep(0.32, 0.92, sin(surf_phase) * 0.5 + 0.5) * wave_zone;
      let shore_foam = smoothstep(0.040, 0.004, coast_dist)
        * smoothstep(0.38, 0.76, fbm(v_world * 4.4 - vec2<f32>(u_time * 0.18, u_time * 0.13)))
        * land_mask;
      let outer_ripple = smoothstep(0.085, 0.022, coast_dist)
        * smoothstep(0.54, 0.84, fbm(v_world * 2.4 + vec2<f32>(-u_time * 0.16, u_time * 0.10)))
        * land_mask;
      let foam_alpha = clamp(
        surf_wave * 0.38 + shore_foam * 0.58 + outer_ripple * 0.24,
        0.0,
        0.78,
      ) * mix(0.22, 1.0, u_detail);
      colour = mix(colour, vec3<f32>(0.702, 0.859, 0.776), foam_alpha);
    }

    // Slow-spinning Maelstrom vortex blended into the central sea.
    if (nr < 1.0) {
      let mask = smoothstep(1.0, 0.14, nr);
      var angle = 0.0;
      if (dist > 1e-5) {
        angle = atan2(rel.y, rel.x);
      }
      let twist = 5.4 * pow(max(0.0, 1.0 - nr), 1.35);
      let spin = u_time * 0.14;
      let swirl_angle = angle + twist - spin;

      let swirl_dir = vec2<f32>(cos(swirl_angle), sin(swirl_angle));
      let radial_flow = fbm(
        swirl_dir * (1.2 + nr * 2.2) + vec2<f32>(nr * 4.2 + u_time * 0.18, -u_time * 0.10),
      );
      let arm_detail = fbm(
        swirl_dir * (2.6 + nr * 1.8) - vec2<f32>(nr * 2.5 - u_time * 0.12, u_time * 0.14),
      );
      let spiral_mask = smoothstep(
        0.38,
        0.82,
        radial_flow * 0.65 + arm_detail * 0.35 + sin(swirl_angle * 4.0 + radial_flow * 2.6) * 0.18,
      );

      let vortex_glow = smoothstep(0.98, 0.20, nr) * smoothstep(0.04, 0.20, nr);
      colour = mix(colour, vec3<f32>(0.26, 0.62, 0.66), vortex_glow * 0.62 * mix(0.55, 1.0, u_detail) * mask);

      let foam_band = smoothstep(0.92, 0.22, nr) * smoothstep(0.06, 0.18, nr);
      colour = mix(
        colour,
        vec3<f32>(0.75, 0.89, 0.86),
        spiral_mask * foam_band * mask * 0.52 * mix(0.30, 1.0, u_detail),
      );

      let eye = smoothstep(0.26, 0.03, nr);
      colour = mix(colour, vec3<f32>(0.03, 0.11, 0.17), eye);
    }
  } else if (cat < 0.25) {
    // Still inland lake (42).
    let breeze_shift = vec2<f32>(sin(u_time * 0.25) * 0.08, cos(u_time * 0.21) * 0.08);
    let lake_warp = vec2<f32>(
      fbm(v_world * 2.8 + breeze_shift),
      fbm(v_world * 2.8 - breeze_shift * 0.85 + vec2<f32>(4.3, 4.3)),
    );
    let calm_field = fbm(v_world * 4.5 + lake_warp * 0.85 + breeze_shift * 1.2);
    let fine_ripple = fbm(v_world * 11.0 - lake_warp * 0.5 + breeze_shift * 1.6);
    let glint = smoothstep(0.68, 0.93, fine_ripple) * (0.75 + 0.25 * sin(u_time * 0.9 + calm_field * 6.28318));

    let lake_deep = vec3<f32>(0.373, 0.718, 0.831);
    let lake_mid = vec3<f32>(0.443, 0.698, 0.863);
    let lake_light = vec3<f32>(0.608, 0.749, 0.925);

    colour = mix(lake_deep, lake_mid, smoothstep(0.25, 0.68, calm_field));
    colour = mix(colour, lake_light, smoothstep(0.55, 0.88, fine_ripple) * 0.55);
    colour = colour + vec3<f32>(0.85, 0.94, 1.0) * (glint * 0.14 * u_detail);
  } else if (cat < 0.42) {
    // River (85): freshwater flowing downhill along +river_dir.
    let flow = river_dir * (u_time * 0.65);
    let flow_perp = vec2<f32>(-river_dir.y, river_dir.x);
    let river_basis = vec2<f32>(dot(v_world, river_dir), dot(v_world, flow_perp));
    let river_warp = vec2<f32>(
      fbm(v_world * 8.0 - flow * 0.6),
      fbm(v_world * 8.0 - flow * 0.45 + vec2<f32>(3.7, 3.7)),
    );
    let current = fbm(v_world * 12.0 + river_warp * 1.15 - flow);
    let threads = fbm(
      river_basis * vec2<f32>(7.0, 22.0) + river_warp * 0.75 - vec2<f32>(u_time * 0.65 * 7.0, 0.0),
    );
    let foam_streaks = fbm(
      river_basis * vec2<f32>(10.0, 32.0) + river_warp * 0.60 - vec2<f32>(u_time * 0.65 * 10.5, 0.0),
    );

    let river_deep = vec3<f32>(0.373, 0.718, 0.831);
    let river_bright = vec3<f32>(0.608, 0.749, 0.925);
    colour = mix(river_deep, river_bright, smoothstep(0.28, 0.78, current * 0.65 + threads * 0.35));
    colour = colour + vec3<f32>(0.84, 0.94, 0.98) * (smoothstep(0.64, 0.90, foam_streaks) * 0.36 * u_detail);
  } else if (cat < 0.58) {
    // Swamp / muddy water (128).
    let swamp_warp = vec2<f32>(
      fbm(v_world * 0.45 + vec2<f32>(u_time * 0.025, -u_time * 0.02)),
      fbm(v_world * 0.45 + vec2<f32>(-u_time * 0.02, u_time * 0.025) + vec2<f32>(4.7, 4.7)),
    );
    let swamp_flow = fbm(v_world * 0.85 + swamp_warp * 0.95 + vec2<f32>(u_time * 0.03, u_time * 0.015));
    let silt = fbm(v_world * 2.1 - swamp_warp * 0.5 + vec2<f32>(-u_time * 0.035, u_time * 0.02));

    let swamp_deep = vec3<f32>(0.353, 0.400, 0.220);
    let swamp_green = vec3<f32>(0.541, 0.600, 0.361);
    let swamp_mud = vec3<f32>(0.651, 0.545, 0.333);
    colour = mix(swamp_deep, swamp_green, smoothstep(0.28, 0.68, swamp_flow));
    colour = mix(colour, swamp_mud, smoothstep(0.52, 0.84, silt) * 0.65);
    colour = colour + vec3<f32>(0.75, 0.80, 0.55) * (smoothstep(0.74, 0.95, silt) * 0.04 * u_detail);
  } else if (cat < 0.75) {
    // Lava / magma (170).
    let lava_warp = vec2<f32>(
      fbm(v_world * 0.65 + vec2<f32>(u_time * 0.08, -u_time * 0.05)),
      fbm(v_world * 0.65 + vec2<f32>(-u_time * 0.06, u_time * 0.08) + vec2<f32>(3.4, 3.4)),
    );
    let magma_field = fbm(v_world * 1.15 + lava_warp * 1.35 + vec2<f32>(u_time * 0.05, u_time * 0.03));
    let fissure = 1.0 - abs(fbm(v_world * 1.85 - lava_warp * 1.1 + vec2<f32>(-u_time * 0.04, u_time * 0.06)) * 2.0 - 1.0);
    let pulse = 0.88 + 0.12 * sin(u_time * 1.1 + magma_field * 4.5);
    let veins = smoothstep(0.45, 0.82, fissure * 0.65 + magma_field * 0.45);
    let cores = smoothstep(0.72, 0.96, fissure * 0.75 + magma_field * 0.35);

    let basalt = vec3<f32>(0.20, 0.05, 0.02);
    let red_orange = vec3<f32>(0.95, 0.25, 0.02);
    let gold_core = vec3<f32>(1.0, 0.78, 0.22);
    colour = mix(basalt, red_orange, veins * pulse);
    colour = mix(colour, gold_core, cores * pulse);
  } else if (cat < 0.92) {
    // Fel / slime (212).
    let fel_warp = vec2<f32>(
      fbm(v_world * 0.70 + vec2<f32>(u_time * 0.07, u_time * 0.04)),
      fbm(v_world * 0.70 + vec2<f32>(-u_time * 0.05, u_time * 0.07) + vec2<f32>(6.1, 6.1)),
    );
    let fel_flow = fbm(v_world * 1.30 + fel_warp * 1.20 + vec2<f32>(-u_time * 0.06, u_time * 0.05));
    let bubble_noise = fbm(v_world * 3.40 + fel_warp * 0.80 + vec2<f32>(u_time * 0.11, -u_time * 0.09));
    let bubble_pulse = 0.85 + 0.15 * sin(u_time * 1.4 + bubble_noise * 6.28318);
    let fel_glow = smoothstep(0.35, 0.78, fel_flow);
    let bubbles = smoothstep(0.66, 0.90, bubble_noise) * bubble_pulse;

    let fel_dark = vec3<f32>(0.04, 0.22, 0.06);
    let fel_neon = vec3<f32>(0.15, 0.82, 0.0);
    let fel_bright = vec3<f32>(0.45, 1.0, 0.28);
    colour = mix(fel_dark, fel_neon, fel_glow);
    colour = mix(colour, fel_bright, bubbles * 0.85);
  } else {
    // Tar / pitch (255).
    let tar_warp = vec2<f32>(
      fbm(v_world * 0.40 + vec2<f32>(u_time * 0.015, -u_time * 0.012)),
      fbm(v_world * 0.40 + vec2<f32>(-u_time * 0.012, u_time * 0.015) + vec2<f32>(2.9, 2.9)),
    );
    let tar_fold = fbm(v_world * 1.05 + tar_warp * 1.05 + vec2<f32>(u_time * 0.018, u_time * 0.01));
    let tar_glint_noise = fbm(v_world * 2.80 - tar_warp * 0.60 + vec2<f32>(-u_time * 0.03, u_time * 0.025));
    let tar_glint = smoothstep(0.74, 0.94, tar_glint_noise) * (0.65 + 0.35 * sin(u_time * 0.7 + tar_fold * 5.0));

    let tar_base = vec3<f32>(0.05, 0.06, 0.09);
    let tar_fold_col = vec3<f32>(0.13, 0.16, 0.22);
    colour = mix(tar_base, tar_fold_col, smoothstep(0.32, 0.74, tar_fold));
    colour = colour + vec3<f32>(0.20, 0.24, 0.32) * (tar_glint * 0.25);
  }

  return colour;
}

@vertex
fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
  var corners = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let corner = corners[vertex];
  var out: VertexOutput;
  out.position = vec4<f32>(corner, 0.0, 1.0);
  out.near_clip = water.inverse_view_projection * vec4<f32>(corner, 1.0, 1.0);
  out.mid_clip = water.inverse_view_projection * vec4<f32>(corner, 0.5, 1.0);
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let near = input.near_clip.xyz / input.near_clip.w;
  let mid = input.mid_clip.xyz / input.mid_clip.w;
  let direction = mid - near;

  let parallel = abs(direction.z) < 1e-9;
  let t = -near.z / select(direction.z, 1.0, parallel);
  if (parallel || t < 0.0) {
    discard;
  }

  let ground = near + direction * t;
  let world_yards = ground.xy + water.origin_world.xy;
  let world_uv = world_yards / water.origin_world.z;
  let v_world = world_uv * water.origin_world.w;

  let outside = world_uv.x < 0.0 || world_uv.y < 0.0 || world_uv.x > 1.0 || world_uv.y > 1.0;
  let clamped_uv = clamp(world_uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
  let sampled_coast = textureSampleLevel(coast_tex, coast_sampler, clamped_uv, 0.0).r;
  let coast_dist = select(sampled_coast, 1.0, outside);

  let lq_tex_size = max(water.maelstrom.w, 1.0);
  let lq_jitter = (vec2<f32>(fbm(v_world * 1.6), fbm(v_world * 1.6 + vec2<f32>(7.3, 7.3))) - vec2<f32>(0.5, 0.5))
    * (0.7 / lq_tex_size);
  let lq_uv = clamp(clamped_uv + lq_jitter, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
  let sampled_lq = textureSampleLevel(liquids_tex, liquids_sampler, lq_uv, 0.0).rgb;
  let lq_sample = select(sampled_lq, vec3<f32>(0.0, 0.5, 0.5), outside);

  let rel = v_world - water.maelstrom.xy;
  let dist = length(rel);
  let nr = select(2.0, dist / water.maelstrom.z, water.maelstrom.z > 0.0);

  let cat = lq_sample.r;
  let river_dir = decode_river_dir(lq_sample.gb);
  var colour = eval_liquid(cat, river_dir, v_world, coast_dist, rel, dist, nr);

  if (!outside && water.time_params.w > 0.5) {
    let outline_strength = water.outline.x;
    if (outline_strength > 0.001) {
      let outline_band = smoothstep(0.0, 0.004, coast_dist)
        * smoothstep(0.022, 0.005, coast_dist)
        * outline_strength;
      colour = mix(colour, vec3<f32>(0.06, 0.14, 0.20), outline_band * 0.55);
    }
  }

  return vec4<f32>(colour, 1.0);
}

@group(1) @binding(0) var<uniform> mesh_vp: mat4x4<f32>;

struct MeshVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) world_xy: vec2<f32>,
  @location(1) @interpolate(flat) cat_flow: u32,
};

@vertex
fn vs_mesh(
  @builtin(vertex_index) vid: u32,
  @location(0) inst_rect: vec3<f32>,
  @location(1) inst_cat_flow: u32,
  @location(2) inst_heights: vec4<f32>,
) -> MeshVertexOutput {
  let quad = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let q = quad[vid];
  let pad = 0.05;
  let world_xy = inst_rect.xy - vec2<f32>(pad, pad) + q * (inst_rect.z + 2.0 * pad);
  let rtc_xy = world_xy - water.origin_world.xy;
  let h_south = mix(inst_heights.x, inst_heights.y, q.x);
  let h_north = mix(inst_heights.z, inst_heights.w, q.x);
  let z = mix(h_south, h_north, q.y) * water.outline.z;
  var out: MeshVertexOutput;
  out.position = mesh_vp * vec4<f32>(rtc_xy, z, 1.0);
  out.world_xy = world_xy;
  out.cat_flow = inst_cat_flow;
  return out;
}

@fragment
fn fs_mesh(input: MeshVertexOutput) -> @location(0) vec4<f32> {
  let world_uv = input.world_xy / water.origin_world.z;
  let v_world = world_uv * water.origin_world.w;
  let coast_dist = textureSampleLevel(coast_tex, coast_sampler, clamp(world_uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).r;
  let r = f32(input.cat_flow & 0xffu) / 255.0;
  let g = f32((input.cat_flow >> 8u) & 0xffu) / 255.0;
  let b = f32((input.cat_flow >> 16u) & 0xffu) / 255.0;
  let rel = v_world - water.maelstrom.xy;
  let dist = length(rel);
  let nr = select(2.0, dist / water.maelstrom.z, water.maelstrom.z > 0.0);
  let river_dir = decode_river_dir(vec2<f32>(g, b));
  let colour = eval_liquid(r, river_dir, v_world, coast_dist, rel, dist, nr);
  return vec4<f32>(colour, 1.0);
}
