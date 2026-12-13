//! Behaviour tests of `gather_tile` through its public contract. Inputs are synthetic parsed ADTs.

#![allow(
    clippy::float_cmp,
    reason = "positions and heights are compared bit for bit against the same arithmetic"
)]

use std::collections::HashSet;

use wowread::adt_terrain::{MCNK_FLAG_IMPASS, outer_vertex};
use wowread::mh2o::LiquidAttributes;
use wowread::world_frame::{AdtCoord, CHUNK_YD, HorizontalBox, TILE_YD, UNIT_YD};

use super::{GatherSettings, TileRequest, gather_tile};
use crate::collision::liquid::LiquidTypeFacts;
use crate::collision::test_support::{
    HAZARD_TYPE, RecordingInputs, TEST_MAP_ID, TestInputs, WATER_TYPE, Xorshift64, flat_adt,
    full_instance, obj0_key, root_key, set_liquids, terrain_index, tile_request, verified_settings,
};
use crate::collision::{
    CollisionError, CollisionLimits, FloorSource, LiquidClass, LiquidSource, PlacementIndex,
    TileCollision, TriangleOrigin, TriangleSource,
};

/// The request tile of most tests.
const TILE: AdtCoord = AdtCoord { x: 10, y: 10 };

/// The east neighbour of `TILE`.
const EAST: AdtCoord = AdtCoord { x: 11, y: 10 };

/// Builds the box of one chunk of a tile, shrunk on every side.
fn chunk_core(tile: AdtCoord, index_x: u8, index_y: u8, margin: f64) -> HorizontalBox {
    let (corner_x, corner_y) = tile.corner();
    let max_x = corner_x - f64::from(index_y) * CHUNK_YD;
    let max_y = corner_y - f64::from(index_x) * CHUNK_YD;
    HorizontalBox {
        min_x: max_x - CHUNK_YD + margin,
        min_y: max_y - CHUNK_YD + margin,
        max_x: max_x - margin,
        max_y: max_y - margin,
    }
}

/// Builds inputs and an index that hold only the given tiles, flat at height 1.
fn world(tiles: &[AdtCoord]) -> (TestInputs, PlacementIndex) {
    let mut inputs = TestInputs::new();
    for &tile in tiles {
        inputs.insert(TEST_MAP_ID, tile, flat_adt(tile, 1.0));
    }
    (inputs, terrain_index(tiles))
}

/// Gathers a whole-tile request with border 0.
fn gather_whole_tile(
    inputs: &TestInputs,
    index: &PlacementIndex,
) -> Result<TileCollision, CollisionError> {
    gather_tile(
        inputs,
        index,
        &tile_request(TILE, 0.0),
        &verified_settings(),
    )
}

/// Gathers a request whose core is a small box inside one chunk.
fn gather_chunk_core(
    inputs: &TestInputs,
    index: &PlacementIndex,
    chunk: (u8, u8),
    border_yd: f64,
) -> Result<TileCollision, CollisionError> {
    let request = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: chunk_core(TILE, chunk.0, chunk.1, 1.0),
        border_yd,
    };
    gather_tile(inputs, index, &request, &verified_settings())
}

/// Reads the message of an `InvalidRequest`.
fn invalid_message(result: Result<TileCollision, CollisionError>) -> String {
    match result {
        Err(CollisionError::InvalidRequest(message)) => message,
        other => panic!("expected InvalidRequest, got {other:?}"),
    }
}

/// Narrows like the gather does, for expected values.
fn narrow(value: f64) -> f32 {
    #[allow(clippy::cast_possible_truncation, reason = "mirrors the stored f32")]
    let narrowed = value as f32;
    narrowed
}

#[test]
fn impassable_chunk_keeps_its_triangles_tagged_and_removes_none() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[5 * 16 + 5].flags = MCNK_FLAG_IMPASS;
    adt.terrain.chunks[5 * 16 + 5].mcvt[0] = -3.0;
    adt.terrain.chunks[5 * 16 + 5].mcvt[144] = 6.0;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let blocked: Vec<_> = collision
        .sources
        .iter()
        .filter(|source| source.origin() == TriangleOrigin::TerrainImpassable)
        .collect();
    assert_eq!(collision.triangles.len(), 256 * 256);
    assert_eq!(blocked.len(), 256);
    assert!(blocked.iter().all(|source| matches!(
        source,
        TriangleSource::Terrain {
            chunk: 85,
            impassable: true,
            ..
        }
    )));
    assert_eq!(collision.stats.impassable_triangles, 256);
    assert_eq!(collision.impassable_chunks.len(), 1);
    let band = collision.impassable_chunks[0];
    assert_eq!((band.tile, band.chunk), (TILE, 85));
    assert_eq!((band.min_z, band.max_z), (-2.0, 7.0));
}

#[test]
fn neighbour_of_an_impassable_chunk_is_not_tagged() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[5 * 16 + 5].flags = MCNK_FLAG_IMPASS;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let next_door = collision.sources.iter().filter(|source| {
        matches!(
            source,
            TriangleSource::Terrain {
                chunk: 86,
                impassable: false,
                ..
            }
        )
    });
    assert_eq!(next_door.count(), 256);
}

#[test]
fn impassable_band_ignores_vertices_that_only_hole_cells_use() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let chunk = &mut adt.terrain.chunks[0];
    chunk.flags = MCNK_FLAG_IMPASS | 0x1_0000;
    chunk.holes_high = [1, 0, 0, 0, 0, 0, 0, 0];
    chunk.mcvt[9] = 100.0;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.impassable_chunks[0].max_z, 1.0);
}

#[test]
fn impassable_band_covers_the_whole_chunk_when_only_part_is_kept() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let chunk = &mut adt.terrain.chunks[0];
    chunk.flags = MCNK_FLAG_IMPASS;
    chunk.mcvt[144] = 9.0;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let tile_box = TILE.bounds();
    let request = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: HorizontalBox {
            max_x: tile_box.max_x - 1.0,
            max_y: tile_box.max_y - 1.0,
            min_x: tile_box.max_x - 5.0,
            min_y: tile_box.max_y - 5.0,
        },
        border_yd: 0.0,
    };
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    assert!(collision.triangles.len() < 256);
    assert_eq!(collision.impassable_chunks.len(), 1);
    assert_eq!(collision.impassable_chunks[0].max_z, 10.0);
}

#[test]
fn impassable_chunk_without_a_kept_triangle_is_not_listed() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[0].flags = MCNK_FLAG_IMPASS;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_chunk_core(&inputs, &index, (8, 8), 0.0).unwrap();
    assert!(collision.impassable_chunks.is_empty());
    assert_eq!(collision.stats.impassable_triangles, 0);
}

#[test]
fn deep_attribute_zero_gives_no_fatigue() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let mut instance = full_instance(0, 0, WATER_TYPE, 5.0);
    instance.attributes = Some(LiquidAttributes {
        fishable: 0,
        deep: 0,
    });
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids.len(), 64);
    assert!(collision.liquids.iter().all(|cell| !cell.fatigue));
}

#[test]
fn a_deep_bit_gives_fatigue_for_that_cell_only() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let mut instance = full_instance(0, 0, WATER_TYPE, 5.0);
    instance.attributes = Some(LiquidAttributes {
        fishable: 0,
        deep: 1 << (3 * 8 + 2),
    });
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let tired: Vec<_> = collision
        .liquids
        .iter()
        .filter(|cell| cell.fatigue)
        .collect();
    assert_eq!(tired.len(), 1);
    assert!(matches!(
        tired[0].source,
        LiquidSource::Adt { cell: 26, .. }
    ));
}

#[test]
fn a_chunk_without_attributes_gives_no_fatigue() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    set_liquids(&mut adt, vec![full_instance(0, 0, WATER_TYPE, 5.0)]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert!(collision.liquids.iter().all(|cell| !cell.fatigue));
}

#[test]
fn unknown_liquid_type_fails_the_gather() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    set_liquids(&mut adt, vec![full_instance(0, 0, 9999, 5.0)]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let result = gather_whole_tile(&inputs, &index);
    assert!(matches!(
        result,
        Err(CollisionError::UnknownLiquidType { tile, id: 9999 }) if tile == TILE
    ));
}

#[test]
fn unknown_liquid_type_outside_the_request_box_is_ignored() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    set_liquids(&mut adt, vec![full_instance(0, 0, 9999, 5.0)]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_chunk_core(&inputs, &index, (8, 8), 0.0).unwrap();
    assert!(collision.liquids.is_empty());
}

#[test]
fn hole_cell_emits_no_triangle_and_its_chunk_is_listed() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[3].holes_low = 1;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let in_hole = collision.sources.iter().filter(|source| {
        matches!(
            source,
            TriangleSource::Terrain { chunk: 3, cell, .. } if [0, 1, 8, 9].contains(cell)
        )
    });
    assert_eq!(in_hole.count(), 0);
    assert_eq!(collision.triangles.len(), 256 * 256 - 16);
    assert_eq!(collision.hole_chunks.len(), 1);
    assert_eq!(collision.hole_chunks[0].chunk, 3);
    assert_eq!(collision.hole_chunks[0].hole_cells, 0x0303);
    assert_eq!(collision.stats.hole_cells, 4);
}

#[test]
fn all_hole_chunk_is_listed_and_emits_nothing() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[7].holes_low = 0xFFFF;
    adt.terrain.chunks[7].flags = MCNK_FLAG_IMPASS;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.triangles.len(), 255 * 256);
    assert_eq!(collision.hole_chunks[0].hole_cells, u64::MAX);
    assert_eq!(collision.stats.hole_cells, 64);
    assert!(collision.impassable_chunks.is_empty());
}

#[test]
fn hole_chunk_outside_the_request_box_is_not_listed() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[3].holes_low = 1;
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_chunk_core(&inputs, &index, (8, 8), 0.0).unwrap();
    assert!(collision.hole_chunks.is_empty());
    assert_eq!(collision.stats.hole_cells, 0);
}

#[test]
fn two_gathers_of_one_request_are_equal() {
    let (mut inputs, index) = world(&[TILE, EAST]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[40].mcvt[20] = 4.0;
    set_liquids(&mut adt, vec![full_instance(40, 0, HAZARD_TYPE, 6.0)]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let first = gather_chunk_core(&inputs, &index, (8, 2), 30.0).unwrap();
    let second = gather_chunk_core(&inputs, &index, (8, 2), 30.0).unwrap();
    assert_eq!(first, second);
    assert!(!first.triangles.is_empty());
}

#[test]
fn gather_does_not_depend_on_the_insertion_order_of_the_inputs() {
    let (mut forward, forward_index) = world(&[TILE, EAST]);
    let mut tile_adt = flat_adt(TILE, 1.0);
    tile_adt.terrain.chunks[40].mcvt[20] = 4.0;
    set_liquids(&mut tile_adt, vec![full_instance(40, 0, HAZARD_TYPE, 6.0)]);
    let mut east_adt = flat_adt(EAST, 2.0);
    east_adt.terrain.chunks[5].mcvt[10] = 3.0;
    forward.insert(TEST_MAP_ID, TILE, tile_adt.clone());
    forward.insert(TEST_MAP_ID, EAST, east_adt.clone());

    let (mut reversed, reversed_index) = world(&[EAST, TILE]);
    reversed.insert(TEST_MAP_ID, EAST, east_adt);
    reversed.insert(TEST_MAP_ID, TILE, tile_adt);

    let settings = verified_settings();
    let request = tile_request(TILE, 30.0);
    let first = gather_tile(&forward, &forward_index, &request, &settings).unwrap();
    let second = gather_tile(&reversed, &reversed_index, &request, &settings).unwrap();
    assert!(!first.triangles.is_empty());
    assert_eq!(first, second);
    let tiles: Vec<(u8, u8)> = first
        .sources
        .iter()
        .filter_map(|source| match source {
            TriangleSource::Terrain { tile, .. } => Some((tile.y, tile.x)),
            _ => None,
        })
        .collect();
    let mut sorted = tiles.clone();
    sorted.sort_unstable();
    let has_halo_tile = tiles.iter().any(|&(_, x)| x == EAST.x);
    assert!(has_halo_tile);
    let is_in_tile_order = tiles == sorted;
    assert!(is_in_tile_order);
}

#[test]
fn triangle_limit_fails_and_names_the_request_tile() {
    let (inputs, index) = world(&[TILE]);
    let mut settings = verified_settings();
    settings.limits = CollisionLimits {
        max_triangles_per_tile: 100,
        ..CollisionLimits::default()
    };
    let result = gather_tile(&inputs, &index, &tile_request(TILE, 0.0), &settings);
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            tile,
            what: "triangles_per_tile",
            value: 101,
            limit: 100,
        }) if tile == TILE
    ));
}

#[test]
fn triangle_limit_equal_to_the_count_passes() {
    let (inputs, index) = world(&[TILE]);
    let count = gather_chunk_core(&inputs, &index, (8, 8), 0.0)
        .unwrap()
        .triangles
        .len();
    let mut settings = verified_settings();
    settings.limits.max_triangles_per_tile = u32::try_from(count).unwrap();
    let request = TileRequest {
        core: chunk_core(TILE, 8, 8, 1.0),
        ..tile_request(TILE, 0.0)
    };
    assert!(gather_tile(&inputs, &index, &request, &settings).is_ok());
    settings.limits.max_triangles_per_tile -= 1;
    assert!(matches!(
        gather_tile(&inputs, &index, &request, &settings),
        Err(CollisionError::LimitExceeded { .. })
    ));
}

#[test]
fn liquid_floor_is_the_terrain_outer_height_of_the_same_cell() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 2.0);
    for (vertex, value) in adt.terrain.chunks[0].mcvt.iter_mut().enumerate() {
        *value = f32::from(u8::try_from(vertex).unwrap()) * 0.5;
    }
    let mut instance = full_instance(0, 0, WATER_TYPE, 1.0);
    instance.exists = 1 << (2 * 8 + 3);
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids.len(), 1);
    let cell = &collision.liquids[0];
    let (row, col) = (2usize, 3usize);
    assert_eq!(outer_vertex(2, 3), row * 17 + col);
    let expected = [
        row * 17 + col,
        row * 17 + col + 1,
        (row + 1) * 17 + col + 1,
        (row + 1) * 17 + col,
    ]
    .map(|vertex| 2.0 + f32::from(u8::try_from(vertex).unwrap()) * 0.5);
    assert_eq!(cell.floor_z, expected);
    assert_eq!(cell.floor_source, [FloorSource::Terrain; 4]);
    assert_eq!(cell.surface_z, [1.0; 4]);
    assert_eq!(collision.stats.liquid_floor_terrain, 4);
}

#[test]
fn liquid_floor_above_the_surface_at_a_shore_is_kept_raw() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 0.0);
    adt.terrain.chunks[0].mcvt[1] = 8.0;
    let mut instance = full_instance(0, 0, WATER_TYPE, 1.0);
    instance.exists = 1;
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids[0].floor_z, [0.0, 8.0, 0.0, 0.0]);
    assert_eq!(collision.liquids[0].surface_z, [1.0; 4]);
}

#[test]
fn liquid_cell_over_a_hole_keeps_the_terrain_height_and_is_counted() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 3.0);
    adt.terrain.chunks[0].holes_low = 1;
    let mut instance = full_instance(0, 0, WATER_TYPE, 1.0);
    instance.exists = 1 | (1 << (4 * 8 + 4));
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids.len(), 2);
    assert_eq!(collision.liquids[0].floor_z, [3.0; 4]);
    assert_eq!(collision.stats.liquid_cells_over_holes, 1);
}

#[test]
fn liquid_surface_follows_the_rectangle_relative_heights() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 0.0);
    let mut instance = full_instance(0, 0, WATER_TYPE, 0.0);
    instance.rect = [2, 3, 2, 2];
    instance.heights = Some(vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
    instance.exists = (1 << (3 * 8 + 2)) | (1 << (3 * 8 + 3));
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids.len(), 2);
    assert_eq!(collision.liquids[0].surface_z, [0.0, 1.0, 4.0, 3.0]);
    assert_eq!(collision.liquids[1].surface_z, [1.0, 2.0, 5.0, 4.0]);
}

#[test]
fn liquid_outline_runs_nw_ne_se_sw_in_frame_f() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 0.0);
    let mut instance = full_instance(0, 0, WATER_TYPE, 1.0);
    instance.exists = 1;
    set_liquids(&mut adt, vec![instance]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let (x, y) = TILE.corner();
    let expected = [
        [narrow(x), narrow(y)],
        [narrow(x), narrow(y - UNIT_YD)],
        [narrow(x - UNIT_YD), narrow(y - UNIT_YD)],
        [narrow(x - UNIT_YD), narrow(y)],
    ];
    assert_eq!(collision.liquids[0].outline, expected);
}

#[test]
fn hazard_type_makes_a_hazard_cell_and_water_a_water_cell() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 0.0);
    let mut water = full_instance(0, 0, WATER_TYPE, 1.0);
    water.exists = 1;
    let mut lava = full_instance(0, 1, HAZARD_TYPE, 1.0);
    lava.exists = 1;
    set_liquids(&mut adt, vec![water, lava]);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(collision.liquids[0].class, LiquidClass::Water);
    assert_eq!(collision.liquids[1].class, LiquidClass::Hazard);
    assert_eq!(collision.liquids[1].liquid_type, 3);
    assert_eq!(collision.stats.liquid_cells, 2);
    assert_eq!(collision.stats.hazard_cells, 1);
    assert!(matches!(
        collision.liquids[1].source,
        LiquidSource::Adt {
            chunk: 0,
            layer: 1,
            cell: 0,
            ..
        }
    ));
}

#[test]
fn mh2o_with_no_instance_gives_no_liquid() {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 0.0);
    set_liquids(&mut adt, Vec::new());
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert!(collision.liquids.is_empty());
    assert_eq!(collision.stats.liquid_cells, 0);
}

#[test]
fn halo_triangle_carries_the_neighbour_tile_chunk_cell_and_fan() {
    let (inputs, index) = world(&[TILE, EAST]);
    let request = tile_request(TILE, 10.0);
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    let halo: Vec<_> = collision
        .sources
        .iter()
        .filter(|source| matches!(source, TriangleSource::Terrain { tile, .. } if *tile == EAST))
        .collect();
    assert!(!halo.is_empty());
    assert!(halo.iter().all(|source| matches!(
        source,
        TriangleSource::Terrain { chunk, cell, .. } if chunk % 16 == 0 && cell % 8 <= 2
    )));
    for fan in 0..4 {
        let expected = TriangleSource::Terrain {
            tile: EAST,
            chunk: 0,
            cell: 0,
            fan,
            impassable: false,
        };
        assert!(halo.contains(&&expected));
    }
}

#[test]
fn halo_tiles_follow_row_then_column_order() {
    let west = AdtCoord { x: 9, y: 10 };
    let north_east = AdtCoord { x: 11, y: 9 };
    let south_west = AdtCoord { x: 9, y: 11 };
    let (inputs, index) = world(&[TILE, EAST, west, north_east, south_west]);
    let request = tile_request(TILE, 10.0);
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    let tiles: Vec<AdtCoord> = collision
        .sources
        .iter()
        .filter_map(|source| match source {
            TriangleSource::Terrain { tile, .. } => Some(*tile),
            _ => None,
        })
        .collect();
    let mut sorted = tiles.clone();
    sorted.sort_by_key(|tile| (tile.y, tile.x));
    assert_eq!(tiles, sorted);
    assert_eq!(tiles.first(), Some(&north_east));
    assert_eq!(tiles.last(), Some(&south_west));
}

#[test]
fn border_zero_with_a_full_core_reads_all_eight_neighbours() {
    let mut tiles = vec![TILE];
    tiles.extend(TILE.neighbours());
    let (inputs, index) = world(&tiles);
    let recording = RecordingInputs::new(inputs);
    let request = tile_request(TILE, 0.0);
    let collision = gather_tile(&recording, &index, &request, &verified_settings()).unwrap();
    let seen: HashSet<_> = recording.seen_keys().into_iter().collect();
    let roots: HashSet<_> = tiles.iter().map(|tile| root_key(*tile)).collect();
    assert_eq!(seen, roots);
    assert_eq!(collision.input_files.len(), 18);
}

#[test]
fn border_zero_with_a_full_core_reads_all_neighbours_at_grid_seams() {
    for tile in [
        AdtCoord { x: 0, y: 0 },
        AdtCoord { x: 63, y: 63 },
        AdtCoord { x: 31, y: 33 },
        AdtCoord { x: 47, y: 5 },
    ] {
        let mut tiles = vec![tile];
        tiles.extend(tile.neighbours());
        let (inputs, index) = world(&tiles);
        let recording = RecordingInputs::new(inputs);
        let request = tile_request(tile, 0.0);
        gather_tile(&recording, &index, &request, &verified_settings()).unwrap();
        assert_eq!(recording.seen_keys().len(), tiles.len(), "tile {tile:?}");
    }
}

#[test]
fn neighbours_that_miss_the_request_box_are_not_read() {
    let mut tiles = vec![TILE];
    tiles.extend(TILE.neighbours());
    let (inputs, index) = world(&tiles);
    let recording = RecordingInputs::new(inputs);
    let request = TileRequest {
        core: chunk_core(TILE, 8, 8, 1.0),
        ..tile_request(TILE, 0.0)
    };
    let collision = gather_tile(&recording, &index, &request, &verified_settings()).unwrap();
    assert_eq!(recording.seen_keys(), vec![root_key(TILE)]);
    assert_eq!(collision.input_files.len(), 18);
}

#[test]
fn input_files_equal_the_index_list_and_cover_every_file_read() {
    let mut tiles = vec![TILE, AdtCoord { x: 40, y: 40 }];
    tiles.extend(TILE.neighbours());
    let (inputs, index) = world(&tiles);
    let recording = RecordingInputs::new(inputs);
    let request = TileRequest {
        core: chunk_core(TILE, 8, 8, 1.0),
        ..tile_request(TILE, TILE_YD)
    };
    let collision = gather_tile(&recording, &index, &request, &verified_settings()).unwrap();
    assert_eq!(collision.input_files, index.input_files(&request).unwrap());
    for key in recording.seen_keys() {
        assert!(collision.input_files.contains(&key));
    }
    let mut sorted = collision.input_files.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(collision.input_files, sorted);
    let mut expected: Vec<_> = TILE
        .neighbours()
        .into_iter()
        .chain([TILE])
        .flat_map(|tile| [root_key(tile), obj0_key(tile)])
        .collect();
    expected.sort();
    assert_eq!(collision.input_files, expected);
}

#[test]
fn missing_request_tile_is_reported() {
    let (_, index) = world(&[TILE]);
    let result = gather_whole_tile(&TestInputs::new(), &index);
    assert!(matches!(result, Err(CollisionError::MissingAdt { tile }) if tile == TILE));
}

#[test]
fn missing_request_tile_is_reported_before_the_index_check() {
    let (_, index) = world(&[EAST]);
    let result = gather_whole_tile(&TestInputs::new(), &index);
    assert!(matches!(result, Err(CollisionError::MissingAdt { .. })));
}

#[test]
fn unreadable_request_tile_names_that_tile() {
    let (mut inputs, index) = world(&[TILE]);
    inputs.insert_unreadable(TEST_MAP_ID, TILE, "bad chunk");
    let result = gather_whole_tile(&inputs, &index);
    assert!(matches!(result, Err(CollisionError::Adt { tile, .. }) if tile == TILE));
}

#[test]
fn unreadable_neighbour_names_that_neighbour() {
    let (mut inputs, index) = world(&[TILE, EAST]);
    inputs.insert_unreadable(TEST_MAP_ID, EAST, "bad chunk");
    let result = gather_whole_tile(&inputs, &index);
    assert!(matches!(result, Err(CollisionError::Adt { tile, .. }) if tile == EAST));
}

#[test]
fn unreadable_neighbour_that_misses_the_request_box_is_not_touched() {
    let (mut inputs, index) = world(&[TILE, EAST]);
    inputs.insert_unreadable(TEST_MAP_ID, EAST, "bad chunk");
    assert!(gather_chunk_core(&inputs, &index, (8, 8), 0.0).is_ok());
}

#[test]
fn neighbour_absent_everywhere_contributes_nothing() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, 10.0);
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    assert!(!collision.sources.is_empty());
    assert!(collision.sources.iter().all(|source| matches!(
        source,
        TriangleSource::Terrain { tile, .. } if *tile == TILE
    )));
}

#[test]
fn neighbour_in_the_index_but_with_no_file_contributes_nothing() {
    let (inputs, _) = world(&[TILE]);
    let index = terrain_index(&[TILE, EAST]);
    let request = tile_request(TILE, 10.0);
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    assert!(!collision.sources.is_empty());
}

#[test]
fn neighbour_in_the_inputs_but_not_in_the_index_is_invalid() {
    let (inputs, _) = world(&[TILE, EAST]);
    let index = terrain_index(&[TILE]);
    let request = tile_request(TILE, 10.0);
    let message = invalid_message(gather_tile(&inputs, &index, &request, &verified_settings()));
    assert!(message.contains("(11, 10)"), "{message}");
}

#[test]
fn request_tile_missing_from_the_index_is_invalid() {
    let (inputs, _) = world(&[TILE]);
    let index = terrain_index(&[EAST]);
    let message = invalid_message(gather_whole_tile(&inputs, &index));
    assert!(message.contains("(10, 10)"), "{message}");
}

#[test]
fn border_below_zero_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, -1.0);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("border"));
}

#[test]
fn border_not_a_number_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, f64::NAN);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("border"));
}

#[test]
fn infinite_border_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, f64::INFINITY);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("border"));
}

#[test]
fn border_above_a_tile_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, TILE_YD + 1.0);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("border"));
}

#[test]
fn border_of_exactly_one_tile_is_accepted() {
    let (inputs, index) = world(&[TILE]);
    let request = tile_request(TILE, TILE_YD);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(result.is_ok());
}

#[test]
fn core_outside_the_tile_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let mut request = tile_request(TILE, 0.0);
    request.core.max_x += 1.0;
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("core"));
}

#[test]
fn core_with_a_non_finite_corner_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let mut request = tile_request(TILE, 0.0);
    request.core.min_y = f64::NAN;
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("core"));
}

#[test]
fn core_with_swapped_corners_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let mut request = tile_request(TILE, 0.0);
    std::mem::swap(&mut request.core.min_x, &mut request.core.max_x);
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("core"));
}

#[test]
fn a_map_id_other_than_the_indexs_is_invalid() {
    let (inputs, index) = world(&[TILE]);
    let mut request = tile_request(TILE, 0.0);
    request.map_id += 1;
    let result = gather_tile(&inputs, &index, &request, &verified_settings());
    assert!(invalid_message(result).contains("map id"));
}

#[test]
fn invalid_request_lists_every_problem_at_once() {
    let (inputs, index) = world(&[TILE]);
    let mut request = tile_request(TILE, f64::NAN);
    request.map_id += 1;
    request.core.max_x += 1.0;
    let message = invalid_message(gather_tile(&inputs, &index, &request, &verified_settings()));
    assert!(message.contains("map id"), "{message}");
    assert!(message.contains("border"), "{message}");
    assert!(message.contains("core"), "{message}");
}

#[test]
fn settings_with_no_rows_list_a_mismatch_for_every_set_id() {
    let rows: Vec<LiquidTypeFacts> = Vec::new();
    let mismatches = GatherSettings::new(CollisionLimits::default(), &rows).unwrap_err();
    assert_eq!(mismatches.len(), 40);
}

#[test]
fn settings_fail_with_the_same_list_as_the_verifier() {
    let mut rows = vec![LiquidTypeFacts {
        id: 1297,
        sound_bank: 2,
        material_id: 130,
        flags: 0,
        spell_id: 0,
    }];
    rows.extend(
        crate::collision::liquid::ADT_HAZARD_LIQUID_TYPES.map(|id| LiquidTypeFacts {
            id,
            sound_bank: 2,
            material_id: 13,
            flags: 0,
            spell_id: 0,
        }),
    );
    let from_settings = GatherSettings::new(CollisionLimits::default(), &rows).unwrap_err();
    let from_verifier = crate::collision::liquid::verify_hazard_sets(&rows).unwrap_err();
    assert_eq!(from_settings, from_verifier);
    assert_eq!(from_settings.len(), 2);
}

#[test]
fn terrain_triangles_are_counter_clockwise_seen_from_above() {
    let (inputs, index) = world(&[TILE]);
    let collision = gather_chunk_core(&inputs, &index, (3, 4), 0.0).unwrap();
    assert!(!collision.triangles.is_empty());
    for triangle in &collision.triangles {
        let [a, b, c] = triangle.map(|id| collision.vertices[usize::try_from(id).unwrap()]);
        let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        assert!(area > 0.0, "triangle {triangle:?} has area {area}");
    }
}

#[test]
fn first_terrain_triangle_sits_on_the_north_west_cell_of_the_tile() {
    let (inputs, index) = world(&[TILE]);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let (x, y) = TILE.corner();
    let positions =
        collision.triangles[0].map(|id| collision.vertices[usize::try_from(id).unwrap()]);
    let center = [narrow(x - UNIT_YD / 2.0), narrow(y - UNIT_YD / 2.0), 1.0];
    let north_east = [narrow(x), narrow(y - UNIT_YD), 1.0];
    let north_west = [narrow(x), narrow(y), 1.0];
    assert_eq!(positions, [center, north_east, north_west]);
    assert_eq!(
        collision.sources[0],
        TriangleSource::Terrain {
            tile: TILE,
            chunk: 0,
            cell: 0,
            fan: 0,
            impassable: false
        }
    );
}

#[test]
fn every_emitted_vertex_is_used_and_chunks_are_not_welded() {
    let (inputs, index) = world(&[TILE]);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    let used: HashSet<u32> = collision.triangles.iter().flatten().copied().collect();
    assert_eq!(used.len(), collision.vertices.len());
    assert_eq!(collision.vertices.len(), 256 * 145);
}

#[test]
fn stats_count_the_terrain_triangles() {
    let (inputs, index) = world(&[TILE]);
    let collision = gather_whole_tile(&inputs, &index).unwrap();
    assert_eq!(
        usize::try_from(collision.stats.terrain_triangles).unwrap(),
        collision.triangles.len()
    );
    assert_eq!(collision.sources.len(), collision.triangles.len());
}

#[test]
fn heap_bytes_covers_the_geometry_and_grows_with_it() {
    let (inputs, index) = world(&[TILE]);
    let small = gather_chunk_core(&inputs, &index, (8, 8), 0.0).unwrap();
    let large = gather_whole_tile(&inputs, &index).unwrap();
    let floor = large.vertices.len() * 12 + large.triangles.len() * 12;
    assert!(large.heap_bytes() >= floor);
    assert!(large.heap_bytes() > small.heap_bytes());
}

#[test]
fn triangles_in_and_liquids_in_match_a_brute_force_filter_on_random_boxes() {
    const SEED: u64 = 0x5EED_0FC0_1115;
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    let mut seeder = Xorshift64::new(SEED);
    for chunk in &mut adt.terrain.chunks {
        for value in &mut chunk.mcvt {
            *value = narrow(seeder.next_f64() * 3.0);
        }
    }
    let mut instances = Vec::new();
    for row in [7u8, 8, 9] {
        for col in [7u8, 8, 9] {
            instances.push(full_instance(row * 16 + col, 0, WATER_TYPE, 2.0));
        }
    }
    set_liquids(&mut adt, instances);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    let request = TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: chunk_core(TILE, 8, 8, 1.0),
        border_yd: 40.0,
    };
    let collision = gather_tile(&inputs, &index, &request, &verified_settings()).unwrap();
    let area = collision.bounds;
    let mut rng = Xorshift64::new(SEED);
    let mut triangle_hits = 0usize;
    let mut liquid_hits = 0usize;
    for case in 0..1000 {
        let is_line = rng.below(10) == 0;
        let width = if is_line { 0.0 } else { rng.next_f64() * 120.0 };
        let height = rng.next_f64() * 120.0;
        let min_x = area.min_x - 20.0 + rng.next_f64() * (area.max_x - area.min_x + 40.0);
        let min_y = area.min_y - 20.0 + rng.next_f64() * (area.max_y - area.min_y + 40.0);
        let probe = HorizontalBox {
            min_x,
            min_y,
            max_x: min_x + width,
            max_y: min_y + height,
        };
        let meets = |points: &[[f32; 2]]| {
            let xs = points.iter().map(|p| f64::from(p[0]));
            let ys = points.iter().map(|p| f64::from(p[1]));
            let low_x = xs.clone().fold(f64::INFINITY, f64::min);
            let high_x = xs.fold(f64::NEG_INFINITY, f64::max);
            let low_y = ys.clone().fold(f64::INFINITY, f64::min);
            let high_y = ys.fold(f64::NEG_INFINITY, f64::max);
            low_x <= probe.max_x
                && probe.min_x <= high_x
                && low_y <= probe.max_y
                && probe.min_y <= high_y
        };
        let expected_triangles: Vec<u32> = collision
            .triangles
            .iter()
            .enumerate()
            .filter(|(_, triangle)| {
                let points = triangle.map(|id| {
                    let vertex = collision.vertices[usize::try_from(id).unwrap()];
                    [vertex[0], vertex[1]]
                });
                meets(&points)
            })
            .map(|(id, _)| u32::try_from(id).unwrap())
            .collect();
        let expected_liquids: Vec<u32> = collision
            .liquids
            .iter()
            .enumerate()
            .filter(|(_, cell)| meets(&cell.outline))
            .map(|(id, _)| u32::try_from(id).unwrap())
            .collect();
        let found_triangles = collision.triangles_in(&probe);
        let found_liquids = collision.liquids_in(&probe);
        assert_eq!(
            found_triangles, expected_triangles,
            "seed {SEED:#x} case {case}"
        );
        assert_eq!(
            found_liquids, expected_liquids,
            "seed {SEED:#x} case {case}"
        );
        triangle_hits += found_triangles.len();
        liquid_hits += found_liquids.len();
    }
    assert!(triangle_hits > 0 && liquid_hits > 0);
}

#[test]
fn triangles_in_a_sub_box_is_ascending_and_smaller_than_the_whole() {
    let (inputs, index) = world(&[TILE]);
    let collision = gather_chunk_core(&inputs, &index, (8, 8), 0.0).unwrap();
    let sub = chunk_core(TILE, 8, 8, 10.0);
    let ids = collision.triangles_in(&sub);
    assert!(!ids.is_empty());
    assert!(ids.len() < collision.triangles.len());
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(
        collision.triangles_in(&collision.bounds).len(),
        collision.triangles.len()
    );
}

/// Gathers a whole-tile request over an ADT whose terrain a test broke.
fn gather_broken_terrain(
    break_terrain: impl FnOnce(&mut Vec<wowread::adt_terrain::TerrainChunk>),
) -> Result<TileCollision, CollisionError> {
    let (mut inputs, index) = world(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    break_terrain(&mut adt.terrain.chunks);
    inputs.insert(TEST_MAP_ID, TILE, adt);
    gather_whole_tile(&inputs, &index)
}

#[test]
fn terrain_with_too_few_chunks_is_an_adt_error() {
    let result = gather_broken_terrain(|chunks| {
        chunks.pop();
    });
    assert!(matches!(result, Err(CollisionError::Adt { tile, .. }) if tile == TILE));
}

#[test]
fn terrain_with_a_repeated_chunk_is_an_adt_error() {
    let result = gather_broken_terrain(|chunks| {
        chunks[1] = chunks[0].clone();
    });
    assert!(matches!(result, Err(CollisionError::Adt { tile, .. }) if tile == TILE));
}

#[test]
fn terrain_with_a_chunk_index_outside_the_grid_is_an_adt_error() {
    let result = gather_broken_terrain(|chunks| {
        chunks[0].index_x = 16;
    });
    assert!(matches!(result, Err(CollisionError::Adt { tile, .. }) if tile == TILE));
}

#[test]
fn terrain_chunks_listed_out_of_order_are_gathered_in_index_order() {
    let in_order = gather_broken_terrain(|_| {}).unwrap();
    let shuffled = gather_broken_terrain(|chunks| chunks.reverse()).unwrap();
    assert_eq!(in_order, shuffled);
}
