// Terrain: one shared grid per DEM tile, displaced in the vertex shader from the Terrain-RGB texture array.
//
// Heights are decoded from RGB exactly as the importer encodes them (formats/terrain-rgb.ts):
//   height_yards = -10000 + (R * 65536 + G * 256 + B) * 0.1
// Positions are relative to the camera origin (RTC). The surface colour comes from the imagery texture array, which
// is the same texture the imagery layer fills, so the terrain shows the same pixels as the flat imagery.

struct Frame {
  view_projection: mat4x4<f32>,
  // x: vertical exaggeration, y: height scale (0 in 2D, 1 at full tilt), z: skirt depth in yards, w: unused.
  params: vec4<f32>,
  // Unit vector from the ground towards the sun, z up.
  sun: vec4<f32>,
};

struct GridVertex {
  // x, y in 0..1 across the tile; z: 1 for a skirt vertex.
  @location(0) grid: vec3<f32>,
};

struct TileInstance {
  // xy: south-west corner relative to the origin (yards), z: edge length (yards), w: unused.
  @location(1) rect: vec4<f32>,
  // xy: UV offset inside the DEM tile, z: UV scale, w: DEM layer (-1 for a flat tile).
  @location(2) dem: vec4<f32>,
  // xy: UV offset inside the imagery layer, z: UV scale, w: imagery layer (-1 for none).
  @location(3) img: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) image_uv: vec2<f32>,
  @location(1) @interpolate(flat) image_layer: i32,
  @location(2) normal: vec3<f32>,
  @location(3) is_skirt: f32,
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var dem_sampler: sampler;
@group(0) @binding(2) var dem: texture_2d_array<f32>;
@group(0) @binding(3) var imagery_sampler: sampler;
@group(0) @binding(4) var imagery: texture_2d_array<f32>;

/// Height in yards of one DEM texel position using nearest sampling so 24-bit Terrain-RGB channels never interpolate
/// across byte-carry boundaries. Flat tiles (layer < 0) are at sea level.
fn height_at(uv: vec2<f32>, layer: i32) -> f32 {
  if (layer < 0) {
    return 0.0;
  }
  let texel = textureSampleLevel(dem, dem_sampler, uv, u32(layer), 0.0);
  let r = round(texel.r * 255.0);
  let g = round(texel.g * 255.0);
  let b = round(texel.b * 255.0);
  return -10000.0 + (r * 65536.0 + g * 256.0 + b) * 0.1;
}

@vertex
fn vs_main(vertex: GridVertex, tile: TileInstance) -> VertexOutput {
  let layer = i32(round(tile.dem.w));
  let scale = frame.params.x * frame.params.y;
  let size = tile.rect.z;
  let local = vertex.grid.xy;
  let is_skirt = vertex.grid.z > 0.5;
  let flat_mode = layer < 0 || scale < 1e-4;

  let dem_uv = tile.dem.xy + local * tile.dem.z;
  var height = 0.0;
  if (!flat_mode) {
    height = height_at(dem_uv, layer) * scale;
  }
  var z = height;
  if (is_skirt) {
    let skirt_drop = frame.params.z * max(scale, 0.0);
    z = max(0.0, z - skirt_drop);
  }

  // Normal from the height field: skip 4 neighbor DEM fetches when flat or on skirt vertices.
  var normal = vec3<f32>(0.0, 0.0, 1.0);
  if (!flat_mode && !is_skirt) {
    let grid_quads = max(tile.rect.w, 8.0);
    let step_uv = tile.dem.z / grid_quads;
    let step_yards = size / grid_quads;
    let uv_west = clamp(dem_uv - vec2<f32>(step_uv, 0.0), vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    let uv_east = clamp(dem_uv + vec2<f32>(step_uv, 0.0), vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    let uv_north = clamp(dem_uv - vec2<f32>(0.0, step_uv), vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    let uv_south = clamp(dem_uv + vec2<f32>(0.0, step_uv), vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
    let h_west = height_at(uv_west, layer) * scale;
    let h_east = height_at(uv_east, layer) * scale;
    let h_north = height_at(uv_north, layer) * scale;
    let h_south = height_at(uv_south, layer) * scale;
    let slope_x = (h_east - h_west) / (2.0 * step_yards);
    let slope_y = (h_south - h_north) / (2.0 * step_yards);
    normal = normalize(vec3<f32>(-slope_x, -slope_y, 1.0));
  }

  let world = tile.rect.xy + local * size;
  var out: VertexOutput;
  out.position = frame.view_projection * vec4<f32>(world, z, 1.0);
  out.image_uv = tile.img.xy + local * tile.img.z;
  out.image_layer = i32(round(tile.img.w));
  out.normal = normal;
  out.is_skirt = select(0.0, 1.0, is_skirt);
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  var base = vec3<f32>(0.19, 0.21, 0.19);
  var alpha = 1.0;
  if (input.image_layer >= 0) {
    let sampled = textureSampleLevel(imagery, imagery_sampler, input.image_uv, u32(input.image_layer), 0.0);
    base = sampled.rgb;
    alpha = sampled.a;
  }
  if (alpha <= 0.004) {
    discard;
  }
  if (input.is_skirt > 0.01 && alpha < 0.98) {
    discard;
  }

  // Crisp 2.5D cartographic hillshade (sun azimuth 315 deg, elevation 45 deg):
  // Normalise against flat ground so level plains keep true imagery brightness while slopes gain warm/cool relief.
  let n = normalize(input.normal);
  let sun_dir = normalize(frame.sun.xyz);
  let ndotl = dot(n, sun_dir);
  let flat_ndotl = max(sun_dir.z, 0.001);
  let relative_light = clamp(ndotl / flat_ndotl, 0.0, 1.42);
  let slope = clamp(1.0 - n.z, 0.0, 1.0);

  let shadow_tint = vec3<f32>(0.78, 0.85, 0.96);
  let sun_tint = vec3<f32>(1.04, 1.01, 0.96);
  let relief_t = smoothstep(0.35, 1.25, relative_light);
  let tinted_light = mix(shadow_tint, sun_tint, relief_t);

  let shade = mix(0.56, 1.14, clamp(relative_light * 0.72, 0.0, 1.0));
  let slope_ao = 1.0 - slope * 0.16;
  let lit = base * tinted_light * shade * slope_ao;
  return vec4<f32>(lit, alpha);
}

@fragment
fn fs_pick(_input: VertexOutput) -> @location(0) vec4<u32> {
  return vec4<u32>(bitcast<u32>(frame.sun.w), 0u, 0u, 0u);
}
