// Displayed terrain surface: the height of the terrain exactly as the terrain pass draws it. Prepended to every shader
// that reads or draws the terrain (terrain.wgsl today; the drape and the route ribbon read it through
// TerrainSurfaceSource). `terrain-surface.ts` is the TypeScript twin: keep every expression line for line identical.
//
// No bindings and no entry points: the DEM texture and sampler are parameters, so each consumer binds its own.
//
// Heights are decoded from RGB exactly as the importer encodes them (formats/terrain-rgb.ts):
//   height_yards = -10000 + (R * 65536 + G * 256 + B) * 0.1

// One terrain tile record as the terrain layer writes it (48 bytes per tile, after the 256-byte header).
struct TerrainTileRecord {
  // xy: south-west corner relative to the origin (yards), z: edge length (yards), w: quads per tile side (32, 16 or 8).
  rect: vec4<f32>,
  // xy: UV offset inside the DEM tile, z: UV scale, w: DEM layer (-1 for a flat tile).
  dem: vec4<f32>,
  // xy: UV offset inside the imagery layer, z: UV scale, w: imagery layer (-1 for none).
  img: vec4<f32>,
};

/// Height in yards of one DEM texel position using nearest sampling so 24-bit Terrain-RGB channels never interpolate
/// across byte-carry boundaries. Flat tiles (layer < 0) are at sea level.
fn height_at(dem_tex: texture_2d_array<f32>, dem_smp: sampler, uv: vec2<f32>, layer: i32) -> f32 {
  if (layer < 0) {
    return 0.0;
  }
  let texel = textureSampleLevel(dem_tex, dem_smp, uv, u32(layer), 0.0);
  let r = round(texel.r * 255.0);
  let g = round(texel.g * 255.0);
  let b = round(texel.b * 255.0);
  return -10000.0 + (r * 65536.0 + g * 256.0 + b) * 0.1;
}

/// Height of one grid vertex as drawn. `grid.xy` is the vertex position across the tile in 0..1 and `grid.z` is 1 for a
/// skirt vertex. Flat when the tile has no DEM layer or the height scale is off.
fn terrain_vertex_z(
  dem_tex: texture_2d_array<f32>,
  dem_smp: sampler,
  grid: vec3<f32>,
  tile: TerrainTileRecord,
  scale: f32,
  skirt_depth: f32,
) -> f32 {
  let layer = i32(round(tile.dem.w));
  let local = grid.xy;
  let is_skirt = grid.z > 0.5;
  let flat_mode = layer < 0 || scale < 1e-4;

  let dem_uv = tile.dem.xy + local * tile.dem.z;
  var height = 0.0;
  if (!flat_mode) {
    height = height_at(dem_tex, dem_smp, dem_uv, layer) * scale;
  }
  var z = height;
  if (is_skirt) {
    z = z - skirt_depth;
  }
  return z;
}

/// Height of the drawn triangle at `xy`, in the record's RTC frame. The grid cell comes from `tile.rect` and its quad
/// count, the three corner heights from `terrain_vertex_z`, and the diagonal splits each cell like the grid mesh does:
/// triangles (a, c, b) and (b, c, d) with a at the cell origin, b one column over, c one row over and d diagonal.
fn displayed_terrain_z(
  dem_tex: texture_2d_array<f32>,
  dem_smp: sampler,
  xy: vec2<f32>,
  tile: TerrainTileRecord,
  scale: f32,
) -> f32 {
  let quads = tile.rect.w;
  let position = clamp((xy - tile.rect.xy) / tile.rect.z * quads, vec2<f32>(0.0, 0.0), vec2<f32>(quads, quads));
  let cell = min(floor(position), vec2<f32>(quads - 1.0, quads - 1.0));
  let fraction = position - cell;
  let u = fraction.x;
  let v = fraction.y;
  let ha = terrain_vertex_z(dem_tex, dem_smp, vec3<f32>(cell / quads, 0.0), tile, scale, 0.0);
  let hb = terrain_vertex_z(dem_tex, dem_smp, vec3<f32>((cell + vec2<f32>(1.0, 0.0)) / quads, 0.0), tile, scale, 0.0);
  let hc = terrain_vertex_z(dem_tex, dem_smp, vec3<f32>((cell + vec2<f32>(0.0, 1.0)) / quads, 0.0), tile, scale, 0.0);
  let hd = terrain_vertex_z(dem_tex, dem_smp, vec3<f32>((cell + vec2<f32>(1.0, 1.0)) / quads, 0.0), tile, scale, 0.0);
  if (u + v <= 1.0) {
    return ha + u * (hb - ha) + v * (hc - ha);
  }
  return hd + (1.0 - u) * (hc - hd) + (1.0 - v) * (hb - hd);
}
