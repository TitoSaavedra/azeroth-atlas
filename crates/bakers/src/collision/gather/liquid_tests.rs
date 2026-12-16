//! Behaviour tests of the WMO liquid cells and their floors through `gather_tile`. Inputs are synthetic parsed models.

#![allow(
    clippy::float_cmp,
    reason = "positions are compared bit for bit against the same arithmetic"
)]

use wowread::wmo::ModfEntry;
use wowread::wmo_collision::{WmoGroupCollision, WmoGroupLiquid, WmoLiquidGrid};
use wowread::world_frame::{AdtCoord, CHUNK_YD, HorizontalBox, ModelRef, ModelTransform, UNIT_YD};

use super::{TileRequest, gather_tile};
use crate::collision::test_support::{
    RecordingInputs, TEST_MAP_ID, TestInputs, box_around, build_index, file_key, flat_adt,
    full_instance, group_quad, list_wmo, modf_at, object_tile, root_key, set_liquids, tile_center,
    verified_settings, wmo_root_input,
};
use crate::collision::{
    CollisionError, FloorSource, LiquidClass, LiquidSource, ObjectTile, PlacementIndex,
    TileCollision, TriangleSource,
};

/// The request tile.
const TILE: AdtCoord = AdtCoord { x: 10, y: 10 };

/// The east neighbour of `TILE`.
const EAST: AdtCoord = AdtCoord { x: 11, y: 10 };

/// Surface height of the pools, in WMO-local yards.
const SURFACE: f32 = 6.0;

/// Height of the placement in F.
const PLACEMENT_Z: f64 = 5.0;

/// A WMO group file id of a test: twice the root id plus the position, so root 100 owns 200 and 201.
fn group_file_id(root_id: u32, position: usize) -> u32 {
    root_id * 2 + u32::try_from(position).unwrap()
}

/// Narrows like the gather does.
fn narrow(value: f64) -> f32 {
    #[allow(clippy::cast_possible_truncation, reason = "mirrors the stored f32")]
    let narrowed = value as f32;
    narrowed
}

/// One grid unit as the `f32` the `MLIQ` corner arithmetic uses.
fn unit() -> f32 {
    narrow(UNIT_YD)
}

/// Gives a local point after a transform, narrowed like the stored cells.
fn at(transform: &ModelTransform, local: [f32; 3]) -> [f32; 3] {
    let moved = transform.apply(local);
    [narrow(moved.x), narrow(moved.y), narrow(moved.z)]
}

/// Builds a group from vertices and triangles with the given liquid.
fn group(
    flags: u32,
    group_liquid: u32,
    liquid: WmoGroupLiquid,
    vertices: Vec<[f32; 3]>,
    triangles: Vec<[u32; 3]>,
) -> WmoGroupCollision {
    let mut result = group_quad(flags, 1.0, 0.0);
    result.group_liquid = group_liquid;
    result.liquid = liquid;
    result.face_ids = (0..triangles.len())
        .map(|id| u32::try_from(id).unwrap())
        .collect();
    result.faces_total = u32::try_from(triangles.len()).unwrap();
    result.bounds = ([-8.0, -8.0, 0.0], [8.0, 8.0, 8.0]);
    result.vertices = vertices;
    result.triangles = triangles;
    result
}

/// Builds the vertices and triangles of axis-aligned squares: `(x0, y0, x1, y1, z)` each.
fn squares(list: &[(f32, f32, f32, f32, f32)]) -> (Vec<[f32; 3]>, Vec<[u32; 3]>) {
    let mut vertices = Vec::new();
    let mut triangles = Vec::new();
    for &(x0, y0, x1, y1, z) in list {
        let base = u32::try_from(vertices.len()).unwrap();
        vertices.extend([[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]]);
        triangles.push([base, base + 1, base + 2]);
        triangles.push([base, base + 2, base + 3]);
    }
    (vertices, triangles)
}

/// Builds an `MLIQ` grid of `tiles` tiles with every vertex at `height`, from the local origin.
fn mliq(tiles: [u32; 2], height: f32, tile_flags: &[u8]) -> WmoLiquidGrid {
    mliq_at([0.0, 0.0, 0.0], tiles, height, tile_flags)
}

/// Builds an `MLIQ` grid from a corner.
fn mliq_at(corner: [f32; 3], tiles: [u32; 2], height: f32, tile_flags: &[u8]) -> WmoLiquidGrid {
    let verts = [tiles[0] + 1, tiles[1] + 1];
    WmoLiquidGrid {
        verts,
        tiles,
        corner,
        heights: vec![height; usize::try_from(verts[0] * verts[1]).unwrap()],
        tile_flags: tile_flags.to_vec(),
        non_finite_heights: 0,
    }
}

/// A group with a one-tile pool at the local origin and the given floor squares.
fn pool_group(floor: &[(f32, f32, f32, f32, f32)]) -> WmoGroupCollision {
    let (vertices, triangles) = squares(floor);
    group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([1, 1], SURFACE, &[0])),
        vertices,
        triangles,
    )
}

/// The inputs and the tile list of a test world.
struct World {
    /// The parsed files.
    inputs: TestInputs,
    /// The tiles of the map with their records.
    tiles: Vec<ObjectTile>,
}

impl World {
    /// Builds a world of flat terrain at height 1.
    fn new(tiles: &[AdtCoord]) -> Self {
        let mut inputs = TestInputs::new();
        for &tile in tiles {
            inputs.insert(TEST_MAP_ID, tile, flat_adt(tile, 1.0));
        }
        Self {
            inputs,
            tiles: tiles.iter().map(|&tile| object_tile(tile)).collect(),
        }
    }

    /// Adds the WMO root of `entry` with the given root flags and groups, and lists the placement in `tile`.
    fn add_wmo(
        &mut self,
        tile: AdtCoord,
        root_flags: u16,
        groups: Vec<WmoGroupCollision>,
        entry: ModfEntry,
    ) {
        let root_id = entry.file_data_id.unwrap();
        let ids: Vec<u32> = (0..groups.len())
            .map(|position| group_file_id(root_id, position))
            .collect();
        let mut root = wmo_root_input(root_id, &ids, 10.0);
        root.root.flags = root_flags;
        self.inputs
            .insert_wmo_root(ModelRef::FileDataId(root_id), root);
        for (position, group) in groups.into_iter().enumerate() {
            self.inputs
                .insert_wmo_group(group_file_id(root_id, position), group);
        }
        list_wmo(&mut self.tiles, tile, entry);
    }

    /// Builds the placement index.
    fn index(&self) -> PlacementIndex {
        build_index(&self.tiles, &self.inputs).0
    }
}

/// The centre of a chunk of `TILE`.
fn centre() -> (f64, f64) {
    let (corner_x, corner_y) = TILE.corner();
    (
        corner_x - 8.0 * CHUNK_YD - CHUNK_YD / 2.0,
        corner_y - 8.0 * CHUNK_YD - CHUNK_YD / 2.0,
    )
}

/// The placement at the centre of the chunk, no rotation.
fn placement() -> ModfEntry {
    let (cx, cy) = centre();
    modf_at(5, 100, (cx, cy, PLACEMENT_Z))
}

/// A request whose core is a box of half side `half` around a point.
fn request(at_point: (f64, f64), half: f64, border_yd: f64) -> TileRequest {
    TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: box_around(at_point.0, at_point.1, half),
        border_yd,
    }
}

/// Gathers the default request around the placement.
fn gather_default(world: &World) -> Result<TileCollision, CollisionError> {
    gather_tile(
        &world.inputs,
        &world.index(),
        &request(centre(), 10.0, 0.0),
        &verified_settings(),
    )
}

#[test]
fn the_floor_is_the_plane_of_the_groups_own_faces_at_each_corner() {
    let u = unit();
    let vertices = vec![
        [0.0, 0.0, 1.0],
        [u, 0.0, 2.0],
        [u, u, 3.0],
        [0.0, u, 4.0],
        [-1.0, -1.0, 8.0],
        [u + 1.0, -1.0, 8.0],
        [u + 1.0, u + 1.0, 8.0],
        [-1.0, u + 1.0, 8.0],
    ];
    let triangles = vec![[0, 1, 2], [0, 2, 3], [4, 5, 6], [4, 6, 7]];
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([1, 1], SURFACE, &[0])),
        vertices,
        triangles,
    );
    let mut world = World::new(&[TILE]);
    let entry = placement();
    let transform = ModelTransform::from_modf(&entry);
    world.add_wmo(TILE, 0x4, vec![pool], entry);
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    let expected = [
        at(&transform, [0.0, 0.0, 1.0])[2],
        at(&transform, [u, 0.0, 2.0])[2],
        at(&transform, [u, u, 3.0])[2],
        at(&transform, [0.0, u, 4.0])[2],
    ];
    assert_eq!(cell.floor_z, expected);
    assert_eq!(cell.floor_source, [FloorSource::GroupFaces; 4]);
    assert_eq!(
        cell.surface_z,
        [narrow(f64::from(SURFACE) + PLACEMENT_Z); 4]
    );
    assert_eq!(collision.stats.liquid_floor_group_faces, 4);
}

#[test]
fn a_floor_in_another_group_of_the_wmo_is_a_placement_floor() {
    let u = unit();
    let pool = pool_group(&[]);
    let (vertices, triangles) = squares(&[(-1.0, -1.0, u + 1.0, u + 1.0, 2.0)]);
    let floor = group(0, 0, WmoGroupLiquid::None, vertices, triangles);
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![pool, floor], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_z, [narrow(2.0 + PLACEMENT_Z); 4]);
    assert_eq!(cell.floor_source, [FloorSource::PlacementFaces; 4]);
    assert_eq!(collision.stats.liquid_floor_placement_faces, 4);
    assert_eq!(collision.stats.liquid_floor_group_faces, 0);
}

#[test]
fn a_skipped_group_is_not_searched_for_a_floor() {
    let u = unit();
    let pool = pool_group(&[]);
    let (vertices, triangles) = squares(&[(-1.0, -1.0, u + 1.0, u + 1.0, 2.0)]);
    let hidden = group(0x80, 0, WmoGroupLiquid::None, vertices, triangles);
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![pool, hidden], placement());
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids[0].floor_source, [FloorSource::Terrain; 4]);
}

#[test]
fn with_no_wmo_face_below_the_floor_is_the_terrain() {
    let mut world = World::new(&[TILE]);
    world.inputs.insert(TEST_MAP_ID, TILE, flat_adt(TILE, 0.0));
    world.add_wmo(TILE, 0x4, vec![pool_group(&[])], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_z, [0.0; 4]);
    assert_eq!(cell.floor_source, [FloorSource::Terrain; 4]);
    assert_eq!(collision.stats.liquid_floor_terrain, 4);
}

#[test]
fn terrain_above_the_surface_is_no_floor_and_the_fallback_applies() {
    let mut world = World::new(&[TILE]);
    world
        .inputs
        .insert(TEST_MAP_ID, TILE, flat_adt(TILE, 100.0));
    world.add_wmo(TILE, 0x4, vec![pool_group(&[])], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    let surface = narrow(f64::from(SURFACE) + PLACEMENT_Z);
    assert_eq!(cell.floor_z, [surface - 2.0; 4]);
    assert_eq!(cell.floor_source, [FloorSource::Fallback; 4]);
    assert_eq!(collision.stats.liquid_floor_fallbacks, 4);
}

#[test]
fn a_corner_over_a_tile_the_map_lacks_falls_back() {
    let (corner_x, _) = TILE.corner();
    let border_y = TILE.bounds().min_y;
    let mut entry = modf_at(5, 100, (corner_x - 8.0 * CHUNK_YD, border_y, PLACEMENT_Z));
    entry.rotation_deg = [0.0; 3];
    let transform = ModelTransform::from_modf(&entry);
    let step = transform.apply([0.0, 1.0, 0.0]).y - transform.apply([0.0, 0.0, 0.0]).y;
    let corner_y = if step < 0.0 { 4.2 } else { -8.4 };
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq_at([0.0, corner_y, 0.0], [1, 1], SURFACE, &[0])),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![pool], entry);
    let index = world.index();
    let request = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: HorizontalBox {
            min_x: corner_x - 8.0 * CHUNK_YD - 10.0,
            max_x: corner_x - 8.0 * CHUNK_YD + 10.0,
            min_y: border_y,
            max_y: border_y + 10.0,
        },
        border_yd: 30.0,
    };
    let collision = gather_tile(&world.inputs, &index, &request, &verified_settings()).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    assert!(
        cell.outline
            .iter()
            .all(|corner| f64::from(corner[1]) < border_y)
    );
    assert_eq!(cell.floor_source, [FloorSource::Fallback; 4]);
    assert_eq!(
        cell.floor_z,
        [narrow(f64::from(SURFACE) + PLACEMENT_Z - 2.0); 4]
    );
}

#[test]
fn a_rotated_wmo_gets_the_same_floors_at_the_rotated_corners() {
    let u = unit();
    let (vertices, triangles) = squares(&[(-1.0, -1.0, u + 1.0, u + 1.0, 2.0)]);
    let build = |rotation: [f64; 3]| {
        let mut entry = placement();
        entry.rotation_deg = rotation;
        let transform = ModelTransform::from_modf(&entry);
        let pool = group(
            0,
            3,
            WmoGroupLiquid::Grid(mliq([1, 1], SURFACE, &[0])),
            vertices.clone(),
            triangles.clone(),
        );
        let mut world = World::new(&[TILE]);
        world.add_wmo(TILE, 0x4, vec![pool], entry);
        (gather_default(&world).unwrap(), transform)
    };
    let (plain, _) = build([0.0; 3]);
    let (turned, transform) = build([0.0, 90.0, 0.0]);
    let cell = &turned.liquids[0];
    assert_eq!(cell.floor_source, [FloorSource::GroupFaces; 4]);
    assert_eq!(cell.floor_z, plain.liquids[0].floor_z);
    assert_ne!(cell.outline, plain.liquids[0].outline);
    let local = [[0.0, 0.0], [u, 0.0], [u, u], [0.0, u]];
    for (corner, local) in cell.outline.iter().zip(local) {
        let expected = at(&transform, [local[0], local[1], 0.0]);
        assert_eq!(*corner, [expected[0], expected[1]]);
    }
}

#[test]
fn a_cell_on_the_border_of_two_adts_gets_equal_floors_in_both_gathers() {
    let u = unit();
    let border_y = TILE.bounds().min_y;
    let (cx, _) = tile_center(TILE);
    let entry = modf_at(5, 100, (cx, border_y, PLACEMENT_Z));
    let transform = ModelTransform::from_modf(&entry);
    let half = u / 2.0;
    let corners = [
        (-half, -half, 1.0),
        (half, -half, 2.0),
        (half, half, 3.0),
        (-half, half, 4.0),
    ];
    let squares_list: Vec<(f32, f32, f32, f32, f32)> = corners
        .iter()
        .map(|&(x, y, z)| (x - 0.5, y - 0.5, x + 0.5, y + 0.5, z))
        .collect();
    let (vertices, triangles) = squares(&squares_list);
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq_at([-half, -half, 0.0], [1, 1], SURFACE, &[0])),
        vertices,
        triangles,
    );
    let mut world = World::new(&[TILE, EAST]);
    world.add_wmo(TILE, 0x4, vec![pool.clone()], entry.clone());
    list_wmo(&mut world.tiles, EAST, entry);
    let index = world.index();
    let tile_box = TILE.bounds();
    let east_box = EAST.bounds();
    let from_tile = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: HorizontalBox {
            min_x: cx - 10.0,
            max_x: cx + 10.0,
            min_y: tile_box.min_y,
            max_y: tile_box.min_y + 10.0,
        },
        border_yd: 0.0,
    };
    let from_east = TileRequest {
        tile: EAST,
        core: HorizontalBox {
            min_y: east_box.max_y - 10.0,
            max_y: east_box.max_y,
            ..from_tile.core
        },
        ..from_tile
    };
    let first = gather_tile(&world.inputs, &index, &from_tile, &verified_settings()).unwrap();
    let second = gather_tile(&world.inputs, &index, &from_east, &verified_settings()).unwrap();
    assert_eq!(first.liquids.len(), 1);
    assert_eq!(second.liquids.len(), 1);
    let faces_of = |collision: &TileCollision| -> Vec<u32> {
        collision
            .sources
            .iter()
            .filter_map(|source| match source {
                TriangleSource::Wmo { face, .. } => Some(*face),
                _ => None,
            })
            .collect()
    };
    assert_ne!(faces_of(&first), faces_of(&second));
    assert_eq!(first.liquids[0], second.liquids[0]);
    let expected: Vec<f32> = corners
        .iter()
        .map(|&(x, y, z)| at(&transform, [x, y, z])[2])
        .collect();
    assert_eq!(first.liquids[0].floor_z.to_vec(), expected);
    assert_eq!(first.liquids[0].floor_source, [FloorSource::GroupFaces; 4]);
}

#[test]
fn a_two_by_one_pool_gives_two_cells_in_tile_order_with_the_corner_order() {
    let u = unit();
    let mut liquid = mliq([2, 1], 0.0, &[0, 0]);
    liquid.heights = vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0];
    let pool = group(0, 3, WmoGroupLiquid::Grid(liquid), Vec::new(), Vec::new());
    let mut world = World::new(&[TILE]);
    let entry = placement();
    let transform = ModelTransform::from_modf(&entry);
    world.add_wmo(TILE, 0x4, vec![pool], entry);
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids.len(), 2);
    let heights = [1.0_f32, 2.0, 3.0, 4.0, 5.0, 6.0];
    let spots = |column: u16| -> [(u16, u16); 4] {
        [(column, 0), (column + 1, 0), (column + 1, 1), (column, 1)]
    };
    for (tile, cell) in collision.liquids.iter().enumerate() {
        let column = u16::try_from(tile).unwrap();
        assert_eq!(
            cell.source,
            LiquidSource::Wmo {
                placement: 0,
                group: 0,
                tile: u32::from(column)
            }
        );
        for (corner, (i, j)) in spots(column).into_iter().enumerate() {
            let local = [f32::from(i) * u, f32::from(j) * u];
            let height = heights[usize::from(j) * 3 + usize::from(i)];
            let expected = at(&transform, [local[0], local[1], height]);
            assert_eq!(cell.outline[corner], [expected[0], expected[1]]);
            assert_eq!(cell.surface_z[corner], expected[2]);
        }
    }
    assert_eq!(collision.stats.liquid_cells, 2);
}

#[test]
fn an_inactive_tile_gives_no_cell_and_a_zero_height_is_kept() {
    let mut world = World::new(&[TILE]);
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([2, 1], 0.0, &[0x0F, 0x00])),
        Vec::new(),
        Vec::new(),
    );
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    assert_eq!(
        cell.source,
        LiquidSource::Wmo {
            placement: 0,
            group: 0,
            tile: 1
        }
    );
    assert_eq!(cell.surface_z, [narrow(PLACEMENT_Z); 4]);
}

#[test]
fn a_cell_outside_the_request_box_is_not_gathered() {
    let mut world = World::new(&[TILE]);
    let entry = placement();
    let transform = ModelTransform::from_modf(&entry);
    world.add_wmo(TILE, 0x4, vec![pool_group(&[])], entry);
    let far = transform.apply([-9.0, -9.0, 0.0]);
    let collision = gather_tile(
        &world.inputs,
        &world.index(),
        &request((far.x, far.y), 0.5, 0.0),
        &verified_settings(),
    )
    .unwrap();
    assert!(collision.liquids.is_empty());
    assert!(collision.placements.is_empty());
    assert_eq!(collision.stats.liquid_cells, 0);
}

/// Gathers one pool group with the given root flags and group liquid id.
fn gather_typed(
    root_flags: u16,
    group_liquid: u32,
    tile_flags: &[u8],
) -> Result<TileCollision, CollisionError> {
    let pool = group(
        0,
        group_liquid,
        WmoGroupLiquid::Grid(mliq(
            [tile_flags.len().try_into().unwrap(), 1],
            3.0,
            tile_flags,
        )),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, root_flags, vec![pool], placement());
    gather_default(&world)
}

#[test]
fn the_root_flag_maps_group_liquid_three_to_a_hazard_type() {
    let collision = gather_typed(0x4, 3, &[0]).unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.liquid_type, 19);
    assert_eq!(cell.class, LiquidClass::Hazard);
    assert!(!cell.fatigue);
    assert_eq!(collision.stats.hazard_cells, 1);
}

#[test]
fn a_water_type_is_a_water_cell() {
    let collision = gather_typed(0x4, 1, &[0]).unwrap();
    assert_eq!(collision.liquids[0].liquid_type, 13);
    assert_eq!(collision.liquids[0].class, LiquidClass::Water);
    assert_eq!(collision.stats.hazard_cells, 0);
}

#[test]
fn without_the_root_flag_the_first_active_tile_decides_group_liquid_fifteen() {
    let collision = gather_typed(0, 15, &[0x0F, 0x02]).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    assert_eq!(collision.liquids[0].liquid_type, 19);
    let water = gather_typed(0, 15, &[0x00]).unwrap();
    assert_eq!(water.liquids[0].liquid_type, 13);
}

#[test]
fn a_group_liquid_of_zero_is_skipped_and_counted_once_per_group() {
    let collision = gather_typed(0x4, 0, &[0, 0, 0]).unwrap();
    assert!(collision.liquids.is_empty());
    assert_eq!(collision.stats.unresolved_wmo_liquids, 1);
    assert_eq!(collision.stats.liquid_cells, 0);
}

#[test]
fn an_id_without_a_row_fails_the_gather() {
    let result = gather_typed(0x4, 1500, &[0]);
    assert!(matches!(
        result,
        Err(CollisionError::UnknownLiquidType { tile, id: 1500 }) if tile == TILE
    ));
}

#[test]
fn a_whole_group_liquid_is_one_cell_at_the_bounding_box_top() {
    let (vertices, triangles) = squares(&[(-3.0, -2.0, 4.0, 5.0, 0.0)]);
    let mut whole = group(0x1000, 1, WmoGroupLiquid::WholeGroup, vertices, triangles);
    whole.bounds = ([-3.0, -2.0, 0.0], [4.0, 5.0, 2.0]);
    let mut world = World::new(&[TILE]);
    let entry = placement();
    let transform = ModelTransform::from_modf(&entry);
    world.add_wmo(TILE, 0x4, vec![whole], entry);
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    assert_eq!(
        cell.source,
        LiquidSource::Wmo {
            placement: 0,
            group: 0,
            tile: 0
        }
    );
    let local = [[-3.0, -2.0], [4.0, -2.0], [4.0, 5.0], [-3.0, 5.0]];
    for (corner, local) in local.into_iter().enumerate() {
        let expected = at(&transform, [local[0], local[1], 2.0]);
        assert_eq!(cell.outline[corner], [expected[0], expected[1]]);
        assert_eq!(cell.surface_z[corner], expected[2]);
    }
    assert_eq!(cell.floor_z, [narrow(PLACEMENT_Z); 4]);
    assert_eq!(cell.floor_source, [FloorSource::GroupFaces; 4]);
    assert_eq!(collision.stats.whole_group_liquids, 1);
    assert_eq!(collision.liquids[0].liquid_type, 13);
}

#[test]
fn a_wmo_with_liquid_and_no_triangle_is_a_placement_the_cell_points_at() {
    let (cx, cy) = centre();
    let (vertices, triangles) = squares(&[(-1.0, -1.0, 1.0, 1.0, 0.0)]);
    let with_faces = group(0, 0, WmoGroupLiquid::None, vertices, triangles);
    let only_liquid = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([1, 1], SURFACE, &[0])),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE]);
    world.add_wmo(
        TILE,
        0,
        vec![with_faces],
        modf_at(5, 100, (cx - 3.0, cy, 5.0)),
    );
    world.add_wmo(
        TILE,
        0x4,
        vec![only_liquid],
        modf_at(9, 101, (cx + 3.0, cy, 5.0)),
    );
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.placements.len(), 2);
    assert_eq!(collision.liquids.len(), 1);
    let LiquidSource::Wmo { placement, .. } = collision.liquids[0].source else {
        panic!("a WMO cell");
    };
    let row = &collision.placements[usize::try_from(placement).unwrap()];
    assert_eq!(row.unique_id, 9);
    assert_eq!(collision.stats.wmo_placements, 2);
}

#[test]
fn the_corner_counters_sum_to_four_per_cell_for_wmo_and_adt_cells() {
    let u = unit();
    let (vertices, triangles) = squares(&[(-1.0, -1.0, u + 1.0, u + 1.0, 2.0)]);
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([2, 1], SURFACE, &[0, 0])),
        vertices,
        triangles,
    );
    let mut world = World::new(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let mut instance = full_instance(136, 0, 1, 0.0);
    instance.exists = (1 << 27) | (1 << 36);
    set_liquids(&mut adt, vec![instance]);
    world.inputs.insert(TEST_MAP_ID, TILE, adt);
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let collision = gather_default(&world).unwrap();
    let adt_cells = 2;
    assert_eq!(collision.liquids.len(), adt_cells + 2);
    assert!(
        collision.liquids[..adt_cells]
            .iter()
            .all(|cell| matches!(cell.source, LiquidSource::Adt { .. }))
    );
    assert!(
        collision.liquids[adt_cells..]
            .iter()
            .all(|cell| matches!(cell.source, LiquidSource::Wmo { .. }))
    );
    let stats = &collision.stats;
    assert_eq!(stats.liquid_floor_group_faces, 6);
    assert_eq!(stats.liquid_floor_placement_faces, 0);
    assert_eq!(stats.liquid_floor_terrain, 4 * 2 + 2);
    assert_eq!(stats.liquid_floor_fallbacks, 0);
    assert_eq!(stats.liquid_cells, 4);
}

#[test]
fn two_gathers_are_equal_and_liquids_in_matches_a_brute_force_filter() {
    let u = unit();
    let (vertices, triangles) = squares(&[(-1.0, -1.0, u + 1.0, u + 1.0, 2.0)]);
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq([2, 1], SURFACE, &[0, 0])),
        vertices,
        triangles,
    );
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let first = gather_default(&world).unwrap();
    let second = gather_default(&world).unwrap();
    assert_eq!(first, second);
    let (cx, cy) = centre();
    let mut boxes = vec![
        box_around(cx, cy, 1.0),
        box_around(cx - 4.0, cy - 4.0, 3.0),
        box_around(cx + 3.0, cy + 3.0, 0.5),
        box_around(cx + 30.0, cy, 1.0),
    ];
    // Boxes that touch or just miss each side of each cell, so every edge comparison is exercised.
    for cell in &first.liquids {
        let xs = cell.outline.map(|corner| f64::from(corner[0]));
        let ys = cell.outline.map(|corner| f64::from(corner[1]));
        let min_x = xs.iter().copied().fold(f64::INFINITY, f64::min);
        let max_x = xs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let min_y = ys.iter().copied().fold(f64::INFINITY, f64::min);
        let max_y = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        for gap in [0.0, 0.001] {
            let side = |min_x: f64, max_x: f64, min_y: f64, max_y: f64| HorizontalBox {
                min_x,
                max_x,
                min_y,
                max_y,
            };
            boxes.push(side(max_x + gap, max_x + 2.0, min_y, max_y));
            boxes.push(side(min_x - 2.0, min_x - gap, min_y, max_y));
            boxes.push(side(min_x, max_x, max_y + gap, max_y + 2.0));
            boxes.push(side(min_x, max_x, min_y - 2.0, min_y - gap));
        }
    }
    for bounds in boxes {
        let expected: Vec<u32> = first
            .liquids
            .iter()
            .enumerate()
            .filter(|(_, cell)| {
                let xs = cell.outline.map(|corner| f64::from(corner[0]));
                let ys = cell.outline.map(|corner| f64::from(corner[1]));
                let min_x = xs.iter().copied().fold(f64::INFINITY, f64::min);
                let max_x = xs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let min_y = ys.iter().copied().fold(f64::INFINITY, f64::min);
                let max_y = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                min_x <= bounds.max_x
                    && max_x >= bounds.min_x
                    && min_y <= bounds.max_y
                    && max_y >= bounds.min_y
            })
            .map(|(index, _)| u32::try_from(index).unwrap())
            .collect();
        assert_eq!(first.liquids_in(&bounds), expected);
    }
}

/// A world with a pool that straddles the border of `TILE` and `EAST`, with no WMO face under it.
fn straddling_world() -> (World, TileRequest) {
    let u = unit();
    let border_y = TILE.bounds().min_y;
    let (cx, _) = tile_center(TILE);
    let entry = modf_at(5, 100, (cx, border_y, PLACEMENT_Z));
    let half = u / 2.0;
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq_at([-half, -half, 0.0], [1, 1], SURFACE, &[0])),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE, EAST]);
    world.add_wmo(TILE, 0x4, vec![pool], entry);
    let request = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: HorizontalBox {
            min_x: cx - 10.0,
            max_x: cx + 10.0,
            min_y: border_y + 0.5,
            max_y: border_y + 10.0,
        },
        border_yd: 0.0,
    };
    (world, request)
}

#[test]
fn the_terrain_pass_reads_a_neighbour_and_every_read_key_is_an_input_file() {
    let (mut world, request) = straddling_world();
    world.inputs.insert(TEST_MAP_ID, EAST, flat_adt(EAST, -3.0));
    let index = world.index();
    let recording = RecordingInputs::new(world.inputs);
    let collision = gather_tile(&recording, &index, &request, &verified_settings()).unwrap();
    let seen = recording.seen_keys();
    assert!(seen.contains(&root_key(EAST)));
    for key in &seen {
        assert!(collision.input_files.contains(key), "{key:?}");
    }
    assert!(seen.contains(&file_key(200)));
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_source, [FloorSource::Terrain; 4]);
    assert!(cell.floor_z.contains(&-3.0));
    assert!(cell.floor_z.contains(&1.0));
}

#[test]
fn a_neighbour_that_exists_and_cannot_be_read_fails_the_terrain_pass() {
    let (mut world, request) = straddling_world();
    world
        .inputs
        .insert_unreadable(TEST_MAP_ID, EAST, "broken terrain");
    let result = gather_tile(
        &world.inputs,
        &world.index(),
        &request,
        &verified_settings(),
    );
    assert!(matches!(
        result,
        Err(CollisionError::Adt { tile, .. }) if tile == EAST
    ));
}

/// The height of the plane of the triangle of `collision` that holds the point, or `None` when no triangle holds it.
fn mesh_height_at(collision: &TileCollision, at_x: f64, at_y: f64) -> Option<f64> {
    let slack = 1e-6;
    for triangle in &collision.triangles {
        let [first, second, third] = triangle.map(|index| {
            let vertex = collision.vertices[usize::try_from(index).unwrap()];
            [
                f64::from(vertex[0]),
                f64::from(vertex[1]),
                f64::from(vertex[2]),
            ]
        });
        let determinant = (second[1] - third[1]) * (first[0] - third[0])
            + (third[0] - second[0]) * (first[1] - third[1]);
        if determinant.abs() < 1e-9 {
            continue;
        }
        let w_first = ((second[1] - third[1]) * (at_x - third[0])
            + (third[0] - second[0]) * (at_y - third[1]))
            / determinant;
        let w_second = ((third[1] - first[1]) * (at_x - third[0])
            + (first[0] - third[0]) * (at_y - third[1]))
            / determinant;
        let w_third = 1.0 - w_first - w_second;
        let inside = w_first >= -slack && w_second >= -slack && w_third >= -slack;
        if inside {
            return Some(w_first * first[2] + w_second * second[2] + w_third * third[2]);
        }
    }
    None
}

#[test]
fn the_terrain_floor_is_the_plane_of_the_fan_triangle_under_the_corner() {
    let mut adt = flat_adt(TILE, 1.0);
    for chunk in &mut adt.terrain.chunks {
        for (index, height) in chunk.mcvt.iter_mut().enumerate() {
            *height = f32::from(u8::try_from((index * 7) % 11).unwrap()) * 0.2;
        }
    }
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq_at([1.0, 0.7, 0.0], [1, 1], SURFACE, &[0])),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE]);
    world.inputs.insert(TEST_MAP_ID, TILE, adt);
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_source, [FloorSource::Terrain; 4]);
    let mut distinct_heights = Vec::new();
    for corner in 0..4 {
        let point = cell.outline[corner];
        let expected = mesh_height_at(&collision, f64::from(point[0]), f64::from(point[1]))
            .expect("a terrain triangle under the corner");
        let actual = f64::from(cell.floor_z[corner]);
        assert!(
            (actual - expected).abs() < 1e-3,
            "corner {corner}: {actual} vs plane {expected}"
        );
        distinct_heights.push(cell.floor_z[corner].to_bits());
    }
    distinct_heights.sort_unstable();
    distinct_heights.dedup();
    assert!(distinct_heights.len() > 1);
}

#[test]
fn a_corner_two_tiles_away_skips_the_terrain_pass_even_when_that_tile_exists() {
    let (vertices, triangles) = squares(&[(-1.0, -1.0, 1.0, 1.0, 0.0)]);
    let mut whole = group(0x1000, 1, WmoGroupLiquid::WholeGroup, vertices, triangles);
    whole.bounds = ([-1100.0, -1100.0, 0.0], [1100.0, 1100.0, 2.0]);
    let mut tiles = Vec::new();
    for x in 8..=12u8 {
        for y in 8..=12u8 {
            tiles.push(AdtCoord { x, y });
        }
    }
    let mut world = World::new(&tiles);
    world.add_wmo(TILE, 0x4, vec![whole], placement());
    let index = world.index();
    let recording = RecordingInputs::new(world.inputs);
    let collision = gather_tile(
        &recording,
        &index,
        &request(centre(), 10.0, 0.0),
        &verified_settings(),
    )
    .unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_source, [FloorSource::Fallback; 4]);
    assert_eq!(cell.floor_z, [narrow(2.0 + PLACEMENT_Z - 2.0); 4]);
    let seen = recording.seen_keys();
    for far in [8u8, 12] {
        for other in 8..=12u8 {
            assert!(!seen.contains(&root_key(AdtCoord { x: far, y: other })));
            assert!(!seen.contains(&root_key(AdtCoord { x: other, y: far })));
        }
    }
}

#[test]
fn a_whole_group_floor_in_another_group_of_the_wmo_is_a_placement_floor() {
    let mut whole = group(
        0x1000,
        1,
        WmoGroupLiquid::WholeGroup,
        Vec::new(),
        Vec::new(),
    );
    whole.bounds = ([-3.0, -2.0, 0.0], [4.0, 5.0, 2.0]);
    let (vertices, triangles) = squares(&[(-4.0, -3.0, 5.0, 6.0, 1.5)]);
    let floor = group(0, 0, WmoGroupLiquid::None, vertices, triangles);
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![whole, floor], placement());
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_z, [narrow(1.5 + PLACEMENT_Z); 4]);
    assert_eq!(cell.floor_source, [FloorSource::PlacementFaces; 4]);
}

#[test]
fn a_whole_group_with_no_wmo_face_below_has_the_terrain_floor() {
    let mut whole = group(
        0x1000,
        1,
        WmoGroupLiquid::WholeGroup,
        Vec::new(),
        Vec::new(),
    );
    whole.bounds = ([-3.0, -2.0, 0.0], [4.0, 5.0, 2.0]);
    let mut world = World::new(&[TILE]);
    world.add_wmo(TILE, 0x4, vec![whole], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    assert_eq!(cell.floor_z, [1.0; 4]);
    assert_eq!(cell.floor_source, [FloorSource::Terrain; 4]);
}

#[test]
fn the_terrain_pass_reads_a_diagonal_neighbour_and_the_corner_in_it_gets_its_floor() {
    let u = unit();
    let bounds = TILE.bounds();
    let diagonal = AdtCoord { x: 11, y: 11 };
    let half = u / 2.0;
    let entry = modf_at(5, 100, (bounds.min_x, bounds.min_y, PLACEMENT_Z));
    let pool = group(
        0,
        3,
        WmoGroupLiquid::Grid(mliq_at([-half, -half, 0.0], [1, 1], SURFACE, &[0])),
        Vec::new(),
        Vec::new(),
    );
    let mut world = World::new(&[TILE]);
    world
        .inputs
        .insert(TEST_MAP_ID, diagonal, flat_adt(diagonal, -3.0));
    world.tiles.push(object_tile(diagonal));
    world.add_wmo(TILE, 0x4, vec![pool], entry);
    let index = world.index();
    let recording = RecordingInputs::new(world.inputs);
    let collision = gather_tile(
        &recording,
        &index,
        &TileRequest {
            map_id: TEST_MAP_ID,
            tile: TILE,
            core: HorizontalBox {
                min_x: bounds.min_x + 0.5,
                max_x: bounds.min_x + 10.0,
                min_y: bounds.min_y + 0.5,
                max_y: bounds.min_y + 10.0,
            },
            border_yd: 0.0,
        },
        &verified_settings(),
    )
    .unwrap();
    assert!(recording.seen_keys().contains(&root_key(diagonal)));
    let cell = &collision.liquids[0];
    let from_diagonal = cell
        .floor_z
        .iter()
        .zip(cell.floor_source.iter())
        .filter(|(z, source)| **z == -3.0 && **source == FloorSource::Terrain)
        .count();
    assert_eq!(from_diagonal, 1, "{cell:?}");
}

#[test]
fn a_fallback_corner_under_a_face_above_the_surface_is_counted_as_such() {
    let u = unit();
    let mut world = World::new(&[TILE]);
    world
        .inputs
        .insert(TEST_MAP_ID, TILE, flat_adt(TILE, 100.0));
    let pool = pool_group(&[(-1.0, -1.0, u + 1.0, u + 1.0, SURFACE + 3.0)]);
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let collision = gather_default(&world).unwrap();
    let cell = &collision.liquids[0];
    let surface = narrow(f64::from(SURFACE) + PLACEMENT_Z);
    assert_eq!(cell.floor_z, [surface - 2.0; 4]);
    assert_eq!(cell.floor_source, [FloorSource::Fallback; 4]);
    assert_eq!(collision.stats.liquid_floor_fallbacks, 4);
    assert_eq!(collision.stats.liquid_fallback_face_above_surface, 4);
    assert_eq!(collision.stats.liquid_fallback_no_face, 0);
}

#[test]
fn a_fallback_corner_with_no_face_over_it_is_counted_as_no_face() {
    let mut world = World::new(&[TILE]);
    world
        .inputs
        .insert(TEST_MAP_ID, TILE, flat_adt(TILE, 100.0));
    world.add_wmo(TILE, 0x4, vec![pool_group(&[])], placement());
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.stats.liquid_floor_fallbacks, 4);
    assert_eq!(collision.stats.liquid_fallback_face_above_surface, 0);
    assert_eq!(collision.stats.liquid_fallback_no_face, 4);
}

#[test]
fn a_wall_over_a_fallback_corner_is_not_a_face_over_it() {
    let mut world = World::new(&[TILE]);
    world
        .inputs
        .insert(TEST_MAP_ID, TILE, flat_adt(TILE, 100.0));
    let mut pool = pool_group(&[]);
    let base = u32::try_from(pool.vertices.len()).unwrap();
    // A vertical quad in the plane y = 0 that spans the corner at the origin and sits above the surface.
    pool.vertices.extend([
        [-1.0, 0.0, SURFACE + 1.0],
        [1.0, 0.0, SURFACE + 1.0],
        [1.0, 0.0, SURFACE + 3.0],
        [-1.0, 0.0, SURFACE + 3.0],
    ]);
    pool.triangles.push([base, base + 1, base + 2]);
    pool.triangles.push([base, base + 2, base + 3]);
    pool.face_ids = (0..pool.triangles.len())
        .map(|id| u32::try_from(id).unwrap())
        .collect();
    pool.faces_total = u32::try_from(pool.triangles.len()).unwrap();
    world.add_wmo(TILE, 0x4, vec![pool], placement());
    let collision = gather_default(&world).unwrap();
    assert_eq!(collision.stats.liquid_floor_fallbacks, 4);
    assert_eq!(collision.stats.liquid_fallback_face_above_surface, 0);
    assert_eq!(collision.stats.liquid_fallback_no_face, 4);
}
