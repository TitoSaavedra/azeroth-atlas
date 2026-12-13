//! Behaviour tests of `gather_tile` with WMO, doodad and M2 placements. Inputs are synthetic parsed models.

#![allow(
    clippy::float_cmp,
    reason = "positions are compared bit for bit against the same arithmetic"
)]

use std::collections::BTreeSet;

use wowread::wmo_collision::{WmoDoodadDef, WmoGroupCollision, WmoGroupLiquid, WmoLiquidGrid};
use wowread::world_frame::{AdtCoord, CHUNK_YD, FileKey, HorizontalBox, ModelRef, UNIT_YD};

use super::{TileRequest, gather_tile};
use crate::collision::test_support::{
    HAZARD_TYPE, ModelFailure, RecordingInputs, TEST_MAP_ID, TestInputs, WATER_TYPE, Xorshift64,
    box_around, build_index, doodad_def, doodad_set, file_key, flat_adt, full_instance, group_quad,
    list_m2, list_wmo, m2_quad, m2_without_collision, mddf_at, modf_at, object_tile, set_liquids,
    tile_center, verified_settings, wmo_root_input,
};
use crate::collision::{
    CollisionError, CollisionInputs, CollisionLimits, LiquidSource, ObjectTile, PlacementIndex,
    PlacementKind, SkipReason, SkippedModel, TileCollision, TriangleOrigin, TriangleSource,
    WmoRootInput,
};

/// The request tile of most tests.
const TILE: AdtCoord = AdtCoord { x: 10, y: 10 };

/// The east neighbour of `TILE`.
const EAST: AdtCoord = AdtCoord { x: 11, y: 10 };

/// Builds a `FileDataID` model reference.
fn id(value: u32) -> ModelRef {
    ModelRef::FileDataId(value)
}

/// The inputs and the tile list of a test world.
struct Scene {
    /// The parsed files.
    inputs: TestInputs,
    /// The tiles of the map with their records.
    tiles: Vec<ObjectTile>,
}

impl Scene {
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

    /// Builds the placement index of the world.
    fn index(&self) -> PlacementIndex {
        build_index(&self.tiles, &self.inputs).0
    }

    /// Adds a WMO root whose groups are squares.
    ///
    /// `groups` lists `(file id, group flags)`; each square has half side `half` at local height `height`.
    fn add_wmo(&mut self, root_id: u32, groups: &[(u32, u32)], half: f32, height: f32) {
        let ids: Vec<u32> = groups.iter().map(|group| group.0).collect();
        self.inputs
            .insert_wmo_root(id(root_id), wmo_root_input(root_id, &ids, 10.0));
        for &(file_id, flags) in groups {
            self.inputs
                .insert_wmo_group(file_id, group_quad(flags, half, height));
        }
    }

    /// Adds an M2 that is a square.
    fn add_m2(&mut self, file_id: u32, half: f32, height: f32) {
        self.inputs
            .insert_m2(id(file_id), m2_quad(file_id, half, height));
    }

    /// Edits a WMO root already added.
    fn edit_root(&mut self, root_id: u32, edit: impl FnOnce(&mut WmoRootInput)) {
        self.inputs.edit_wmo_root(&id(root_id), edit);
    }
}

/// Builds a request whose core is a square around a point of the request tile.
fn request(tile: AdtCoord, at: (f64, f64), half: f64, border_yd: f64) -> TileRequest {
    TileRequest {
        map_id: TEST_MAP_ID,
        tile,
        core: box_around(at.0, at.1, half),
        border_yd,
    }
}

/// Gathers with the verified settings.
fn gather(
    inputs: &dyn CollisionInputs,
    index: &PlacementIndex,
    request: &TileRequest,
) -> Result<TileCollision, CollisionError> {
    gather_tile(inputs, index, request, &verified_settings())
}

/// The north-west corner of a chunk in F.
fn chunk_nw(tile: AdtCoord, index_x: u8, index_y: u8) -> (f64, f64) {
    let (corner_x, corner_y) = tile.corner();
    (
        corner_x - f64::from(index_y) * CHUNK_YD,
        corner_y - f64::from(index_x) * CHUNK_YD,
    )
}

/// The centre of a chunk in F.
fn chunk_center(tile: AdtCoord, index_x: u8, index_y: u8) -> (f64, f64) {
    let (x, y) = chunk_nw(tile, index_x, index_y);
    (x - CHUNK_YD / 2.0, y - CHUNK_YD / 2.0)
}

/// The indices of the triangles that do not come from the terrain.
fn model_triangles(collision: &TileCollision) -> Vec<usize> {
    collision
        .sources
        .iter()
        .enumerate()
        .filter(|(_, source)| {
            !matches!(
                source.origin(),
                TriangleOrigin::Terrain | TriangleOrigin::TerrainImpassable
            )
        })
        .map(|(index, _)| index)
        .collect()
}

/// The corners of one triangle.
fn corners(collision: &TileCollision, triangle: usize) -> [[f32; 3]; 3] {
    collision.triangles[triangle].map(|vertex| collision.vertices[vertex as usize])
}

/// Tells whether a triangle faces up (counter-clockwise seen from +z).
fn faces_up(collision: &TileCollision, triangle: usize) -> bool {
    let [a, b, c] = corners(collision, triangle);
    let cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    cross > 0.0
}

/// The model triangles as sorted bit patterns of their corners.
fn model_triangle_set(collision: &TileCollision) -> Vec<[[u32; 3]; 3]> {
    let mut set: Vec<[[u32; 3]; 3]> = model_triangles(collision)
        .into_iter()
        .map(|triangle| corners(collision, triangle).map(|corner| corner.map(f32::to_bits)))
        .collect();
    set.sort_unstable();
    set
}

/// A group with one square and the given faces ids, doodad references and flags.
fn group_with(flags: u32, refs: &[u16]) -> WmoGroupCollision {
    let mut group = group_quad(flags, 3.0, 0.0);
    group.doodad_refs = refs.to_vec();
    group
}

#[test]
fn a_wmo_across_a_tile_border_gives_both_gathers_the_same_triangles() {
    let border_y = TILE.bounds().min_y;
    let (cx, _) = tile_center(TILE);
    let mut scene = Scene::new(&[TILE, EAST]);
    scene.add_wmo(100, &[(200, 0)], 20.0, 0.0);
    let entry = modf_at(7, 100, (cx, border_y, 5.0));
    list_wmo(&mut scene.tiles, TILE, entry.clone());
    list_wmo(&mut scene.tiles, EAST, entry);
    let index = scene.index();
    let tile_box = TILE.bounds();
    let east_box = EAST.bounds();
    let from_tile = TileRequest {
        core: HorizontalBox {
            min_x: cx - 30.0,
            max_x: cx + 30.0,
            min_y: tile_box.min_y,
            max_y: tile_box.min_y + 30.0,
        },
        ..request(TILE, (cx, border_y), 1.0, 0.0)
    };
    let from_east = TileRequest {
        tile: EAST,
        core: HorizontalBox {
            min_x: cx - 30.0,
            max_x: cx + 30.0,
            min_y: east_box.max_y - 30.0,
            max_y: east_box.max_y,
        },
        ..from_tile
    };
    let first = gather(&scene.inputs, &index, &from_tile).unwrap();
    let second = gather(&scene.inputs, &index, &from_east).unwrap();
    assert_eq!(model_triangle_set(&first).len(), 2);
    assert_eq!(model_triangle_set(&first), model_triangle_set(&second));
    assert_eq!(first.placements, second.placements);
}

#[test]
fn a_triangle_one_yard_outside_the_core_is_in_with_a_border_of_two_and_out_with_half_a_yard() {
    let (_, cy) = tile_center(TILE);
    let north_edge = TILE.bounds().max_x;
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 2.0, 0.0);
    list_wmo(
        &mut scene.tiles,
        TILE,
        modf_at(7, 100, (north_edge + 3.0, cy, 5.0)),
    );
    let index = scene.index();
    let core_center = (north_edge - 10.0, cy);
    let wide = request(TILE, core_center, 10.0, 2.0);
    let narrow = request(TILE, core_center, 10.0, 0.5);
    let with_border = gather(&scene.inputs, &index, &wide).unwrap();
    let without = gather(&scene.inputs, &index, &narrow).unwrap();
    assert_eq!(model_triangles(&with_border).len(), 2);
    assert!(model_triangles(&without).is_empty());
    assert!(without.placements.is_empty());
}

#[test]
fn a_river_cell_under_an_m2_deck_keeps_both_and_the_floor_stays_the_terrain() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    set_liquids(&mut adt, vec![full_instance(136, 0, WATER_TYPE, 10.0)]);
    scene.inputs.insert(TEST_MAP_ID, TILE, adt);
    let mut deck_model = m2_quad(400, 3.0, 0.0);
    if let Some(deck_collision) = deck_model.collision.as_mut() {
        // Stored winding faces down while the stored normals face up, so the gather must flip both.
        deck_collision.triangles = vec![[0, 2, 1], [0, 3, 2]];
    }
    scene.inputs.insert_m2(id(400), deck_model);
    list_m2(&mut scene.tiles, TILE, mddf_at(7, 400, (cx, cy, 14.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let deck = model_triangles(&collision);
    assert_eq!(deck.len(), 2);
    for &triangle in &deck {
        assert!(matches!(
            collision.sources[triangle],
            TriangleSource::M2 { .. }
        ));
        assert!(faces_up(&collision, triangle));
        assert!(
            corners(&collision, triangle)
                .iter()
                .all(|corner| corner[2] == 14.0)
        );
    }
    assert!(collision.stats.terrain_triangles > 0);
    let river: Vec<_> = collision
        .liquids
        .iter()
        .filter(|cell| matches!(cell.source, LiquidSource::Adt { chunk: 136, .. }))
        .collect();
    assert!(!river.is_empty());
    for cell in river {
        assert_eq!(cell.surface_z, [10.0; 4]);
        assert_eq!(cell.floor_z, [1.0; 4]);
    }
}

#[test]
fn a_hole_cell_has_no_terrain_triangle_and_the_tunnel_floor_below_it_is_gathered() {
    let (origin_x, origin_y) = chunk_nw(TILE, 8, 8);
    let hole_center = (origin_x - 3.0 * UNIT_YD, origin_y - 3.0 * UNIT_YD);
    let mut scene = Scene::new(&[TILE]);
    let mut adt = flat_adt(TILE, 1.0);
    adt.terrain.chunks[136].holes_low = 1 << 5;
    scene.inputs.insert(TEST_MAP_ID, TILE, adt);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    list_wmo(
        &mut scene.tiles,
        TILE,
        modf_at(7, 100, (hole_center.0, hole_center.1, -14.0)),
    );
    let index = scene.index();
    let collision = gather(
        &scene.inputs,
        &index,
        &request(TILE, hole_center, 20.0, 0.0),
    )
    .unwrap();
    let in_hole = collision.sources.iter().filter(|source| {
        matches!(
            source,
            TriangleSource::Terrain { chunk: 136, cell, .. } if [18, 19, 26, 27].contains(cell)
        )
    });
    assert_eq!(in_hole.count(), 0);
    let beside = collision.sources.iter().any(|source| {
        matches!(
            source,
            TriangleSource::Terrain {
                chunk: 136,
                cell: 0,
                ..
            }
        )
    });
    assert!(beside);
    let tunnel = model_triangles(&collision);
    assert_eq!(tunnel.len(), 2);
    for triangle in tunnel {
        assert!(
            corners(&collision, triangle)
                .iter()
                .all(|corner| corner[2] == -14.0)
        );
    }
    assert_eq!(collision.hole_chunks.len(), 1);
    assert_eq!(collision.hole_chunks[0].chunk, 136);
    assert_eq!(
        collision.hole_chunks[0].hole_cells,
        (0x3 << 18) | (0x3 << 26)
    );
}

#[test]
fn two_gathers_with_models_are_equal_field_by_field() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0x2000)], 3.0, 0.0);
    scene.add_m2(400, 2.0, 0.0);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    list_m2(&mut scene.tiles, TILE, mddf_at(9, 400, (cx + 5.0, cy, 2.0)));
    let index = scene.index();
    let first = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 10.0)).unwrap();
    let second = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 10.0)).unwrap();
    assert_eq!(first, second);
    assert!(!model_triangles(&first).is_empty());
}

#[test]
fn an_m2_read_over_a_parse_limit_fails_the_gather_and_names_the_request_tile() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_m2(400, 2.0, 0.0);
    list_m2(&mut scene.tiles, TILE, mddf_at(7, 400, (cx, cy, 0.0)));
    let index = scene.index();
    scene.inputs.fail_m2(
        id(400),
        ModelFailure::OverLimit {
            what: "m2 collision indices",
            value: 2_000_000,
            limit: 1_048_576,
        },
    );
    let result = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0));
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            tile,
            what: "m2 collision indices",
            value: 2_000_000,
            limit: 1_048_576,
        }) if tile == TILE
    ));
}

#[test]
fn a_group_read_over_a_parse_limit_fails_the_gather_instead_of_skipping_the_group() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    list_wmo(&mut scene.tiles, TILE, modf_at(7, 100, (cx, cy, 0.0)));
    let index = scene.index();
    scene.inputs.fail_wmo_group(
        200,
        ModelFailure::OverLimit {
            what: "wmo group faces",
            value: 2_000_000,
            limit: 1_048_576,
        },
    );
    let result = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0));
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            what: "wmo group faces",
            ..
        })
    ));
}

#[test]
fn more_placements_than_the_cap_fail_and_a_count_equal_to_the_cap_passes() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_m2(400, 2.0, 0.0);
    list_m2(&mut scene.tiles, TILE, mddf_at(1, 400, (cx, cy, 0.0)));
    list_m2(&mut scene.tiles, TILE, mddf_at(2, 400, (cx + 4.0, cy, 0.0)));
    let index = scene.index();
    let mut settings = verified_settings();
    settings.limits.max_placements_per_tile = 2;
    let wanted = request(TILE, (cx, cy), 10.0, 0.0);
    assert!(gather_tile(&scene.inputs, &index, &wanted, &settings).is_ok());
    settings.limits.max_placements_per_tile = 1;
    let result = gather_tile(&scene.inputs, &index, &wanted, &settings);
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            tile,
            what: "placements_per_tile",
            value: 2,
            limit: 1,
        }) if tile == TILE
    ));
}

#[test]
fn model_triangles_count_against_the_triangle_cap() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_m2(400, 2.0, 0.0);
    list_m2(&mut scene.tiles, TILE, mddf_at(1, 400, (cx, cy, 0.0)));
    let index = scene.index();
    let wanted = request(TILE, (cx, cy), 10.0, 0.0);
    let total = gather(&scene.inputs, &index, &wanted)
        .unwrap()
        .triangles
        .len();
    let mut settings = verified_settings();
    settings.limits = CollisionLimits {
        max_triangles_per_tile: u32::try_from(total).unwrap(),
        ..CollisionLimits::default()
    };
    assert!(gather_tile(&scene.inputs, &index, &wanted, &settings).is_ok());
    settings.limits.max_triangles_per_tile -= 1;
    let result = gather_tile(&scene.inputs, &index, &wanted, &settings);
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            tile,
            what: "triangles_per_tile",
            ..
        }) if tile == TILE
    ));
}

#[test]
fn every_model_source_names_its_row_and_the_origins_follow_wmo_doodad_m2_order() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0x2000)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(200, {
        let mut group = group_with(0, &[]);
        group.face_ids = vec![10, 11];
        group
    });
    scene.inputs.insert_wmo_group(201, {
        let mut group = group_with(0x2000, &[0]);
        group.face_ids = vec![4, 5];
        group
    });
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(300, [0.0, 0.0, 0.0])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    scene.add_m2(300, 1.0, 0.5);
    scene.add_m2(400, 2.0, 0.0);
    list_m2(
        &mut scene.tiles,
        TILE,
        mddf_at(9, 400, (cx + 20.0, cy, 0.0)),
    );
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 30.0, 0.0)).unwrap();
    let rows: Vec<(PlacementKind, u32)> = collision
        .placements
        .iter()
        .map(|row| (row.kind, row.unique_id))
        .collect();
    assert_eq!(rows, vec![(PlacementKind::Wmo, 5), (PlacementKind::M2, 9)]);
    let model = model_triangles(&collision);
    let origins: Vec<TriangleOrigin> = model
        .iter()
        .map(|&triangle| collision.sources[triangle].origin())
        .collect();
    let mut sorted = origins.clone();
    sorted.sort();
    assert_eq!(origins, sorted);
    assert_eq!(
        origins,
        [
            vec![TriangleOrigin::Wmo; 4],
            vec![TriangleOrigin::WmoDoodad; 2],
            vec![TriangleOrigin::M2; 2]
        ]
        .concat()
    );
    let wmo: BTreeSet<(u16, u32, u32)> = model
        .iter()
        .filter_map(|&triangle| match collision.sources[triangle] {
            TriangleSource::Wmo {
                placement: 0,
                group,
                group_flags,
                face,
            } => Some((group, group_flags, face)),
            _ => None,
        })
        .collect();
    let expected: BTreeSet<(u16, u32, u32)> =
        [(0, 0, 10), (0, 0, 11), (1, 0x2000, 4), (1, 0x2000, 5)]
            .into_iter()
            .collect();
    assert_eq!(wmo, expected);
    let doodad: BTreeSet<u32> = model
        .iter()
        .filter_map(|&index| match collision.sources[index] {
            TriangleSource::WmoDoodad {
                placement: 0,
                doodad: 0,
                model_file_id: 300,
                group: 1,
                group_flags: 0x2000,
                triangle,
            } => Some(triangle),
            _ => None,
        })
        .collect();
    assert_eq!(doodad, BTreeSet::from([0, 1]));
    let m2: BTreeSet<u32> = model
        .iter()
        .filter_map(|&index| match collision.sources[index] {
            TriangleSource::M2 {
                placement: 1,
                triangle,
            } => Some(triangle),
            _ => None,
        })
        .collect();
    assert_eq!(m2, BTreeSet::from([0, 1]));
    assert_eq!(collision.stats.wmo_placements, 1);
    assert_eq!(collision.stats.m2_placements, 1);
    assert_eq!(collision.stats.wmo_groups, 2);
    assert_eq!(collision.stats.wmo_faces, 4);
    assert_eq!(collision.stats.doodads, 1);
    assert_eq!(collision.stats.m2_triangles, 4);
}

#[test]
fn rows_are_sorted_and_list_only_placements_that_emitted_triangles() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    scene.add_m2(400, 2.0, 0.0);
    scene.inputs.fail_wmo_root(id(101), ModelFailure::Missing);
    list_wmo(&mut scene.tiles, TILE, modf_at(30, 100, (cx, cy, 0.0)));
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx + 3.0, cy, 0.0)));
    list_wmo(&mut scene.tiles, TILE, modf_at(99, 101, (cx, cy, 0.0)));
    list_m2(&mut scene.tiles, TILE, mddf_at(2, 400, (cx, cy + 3.0, 0.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let rows: Vec<(PlacementKind, u32)> = collision
        .placements
        .iter()
        .map(|row| (row.kind, row.unique_id))
        .collect();
    assert_eq!(
        rows,
        vec![
            (PlacementKind::Wmo, 5),
            (PlacementKind::Wmo, 30),
            (PlacementKind::M2, 2)
        ]
    );
    let by_row: Vec<u32> = model_triangles(&collision)
        .iter()
        .filter_map(|&triangle| match collision.sources[triangle] {
            TriangleSource::Wmo { placement, .. } => Some(placement),
            _ => None,
        })
        .collect();
    assert_eq!(by_row, vec![0, 0, 1, 1]);
    let m2_rows: Vec<u32> = collision
        .sources
        .iter()
        .filter_map(|source| match source {
            TriangleSource::M2 { placement, .. } => Some(*placement),
            _ => None,
        })
        .collect();
    assert_eq!(m2_rows, vec![2, 2]);
}

#[test]
fn a_wmo_row_keeps_the_stored_box_extent_and_the_stored_up_position() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut entry = modf_at(7, 100, (cx, cy, 55.0));
    let east = wowread::world_frame::HALF_MAP_YD - cy;
    let south = wowread::world_frame::HALF_MAP_YD - cx;
    entry.bounds_min = [east, 3.0, south];
    entry.bounds_max = [east + 260.0, 77.0, south + 40.0];
    list_wmo(&mut scene.tiles, TILE, entry);
    scene.add_m2(400, 2.0, 0.0);
    list_m2(&mut scene.tiles, TILE, mddf_at(8, 400, (cx, cy, 0.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let wmo = &collision.placements[0];
    assert_eq!(wmo.stored_extent_yd, Some(260.0));
    assert_eq!(wmo.stored_bounds.expect("a WMO row has its box").1[2], 77.0);
    assert_eq!(wmo.position[2], 55.0);
    assert_eq!(wmo.kind, PlacementKind::Wmo);
    let m2 = &collision.placements[1];
    assert_eq!(m2.stored_bounds, None);
    assert_eq!(m2.stored_extent_yd, None);
}

#[test]
fn input_files_equal_the_index_list_and_cover_every_model_file_the_gather_read() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0)], 3.0, 0.0);
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(300, [0.0, 0.0, 0.0])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    scene.inputs.insert_wmo_group(201, group_with(0, &[0]));
    scene.add_m2(300, 1.0, 0.0);
    scene.add_m2(400, 1.0, 0.0);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    list_m2(&mut scene.tiles, TILE, mddf_at(9, 400, (cx, cy, 0.0)));
    let index = scene.index();
    let recording = RecordingInputs::new(scene.inputs);
    let wanted = request(TILE, (cx, cy), 10.0, 0.0);
    let collision = gather(&recording, &index, &wanted).unwrap();
    assert_eq!(collision.input_files, index.input_files(&wanted).unwrap());
    let seen = recording.seen_keys();
    for key in [100, 200, 201, 300, 400].map(file_key) {
        assert!(seen.contains(&key), "{key:?}");
    }
    for key in seen {
        assert!(collision.input_files.contains(&key), "{key:?}");
    }
}

#[test]
fn an_unreadable_group_is_listed_among_the_input_files_and_skipped_with_its_reason() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0)], 3.0, 0.0);
    scene
        .inputs
        .fail_wmo_group(200, ModelFailure::Malformed("boom".to_owned()));
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert!(collision.input_files.contains(&file_key(200)));
    let expected = SkippedModel {
        model: id(200),
        reason: SkipReason::Unreadable("format error: boom".to_owned()),
        unique_ids: vec![5],
    };
    assert_eq!(collision.stats.skipped_models, vec![expected]);
    assert_eq!(collision.stats.wmo_faces, 2);
    assert_eq!(collision.placements.len(), 1);
}

#[test]
fn a_missing_m2_an_encrypted_root_and_an_unreadable_group_are_skipped_and_the_gather_succeeds() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(101, &[(210, 0), (211, 0)], 3.0, 0.0);
    scene
        .inputs
        .fail_wmo_group(210, ModelFailure::Malformed("bad".to_owned()));
    scene.inputs.fail_wmo_root(id(100), ModelFailure::Encrypted);
    list_m2(&mut scene.tiles, TILE, mddf_at(3, 400, (cx, cy, 0.0)));
    list_wmo(&mut scene.tiles, TILE, modf_at(4, 100, (cx, cy, 0.0)));
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 101, (cx, cy, 0.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let skipped = &collision.stats.skipped_models;
    let expected = vec![
        SkippedModel {
            model: id(100),
            reason: SkipReason::Encrypted,
            unique_ids: vec![4],
        },
        SkippedModel {
            model: id(210),
            reason: SkipReason::Unreadable("format error: bad".to_owned()),
            unique_ids: vec![5],
        },
        SkippedModel {
            model: id(400),
            reason: SkipReason::Missing,
            unique_ids: vec![3],
        },
    ];
    assert_eq!(skipped, &expected);
    assert_eq!(collision.placements.len(), 1);
    assert_eq!(collision.placements[0].unique_id, 5);
}

#[test]
fn a_record_with_neither_an_id_nor_a_path_is_skipped_as_missing_by_the_gather() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    let mut entry = mddf_at(7, 400, (cx, cy, 0.0));
    entry.file_data_id = None;
    list_m2(&mut scene.tiles, TILE, entry);
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let expected = SkippedModel {
        model: ModelRef::Path(String::new()),
        reason: SkipReason::Missing,
        unique_ids: vec![7],
    };
    assert_eq!(collision.stats.skipped_models, vec![expected]);
}

#[test]
fn skipped_groups_add_no_triangle_no_doodad_reference_and_are_counted() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0), (202, 0), (203, 0)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(200, group_with(0x80, &[0]));
    scene.inputs.insert_wmo_group(201, group_with(0, &[0]));
    scene
        .inputs
        .insert_wmo_group(202, group_with(0x400_0000, &[0]));
    scene.inputs.insert_wmo_group(203, group_with(0, &[1]));
    scene.edit_root(100, |root| {
        root.root.groups[1].name = Some("AntiPortal".to_owned());
        root.root.doodads = vec![
            doodad_def(300, [0.0, 0.0, 0.0]),
            doodad_def(301, [0.0, 0.0, 0.0]),
        ];
        root.root.doodad_sets = vec![doodad_set(0, 2)];
    });
    scene.add_m2(300, 1.0, 0.0);
    scene.add_m2(301, 1.0, 0.0);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.wmo_groups_skipped, 3);
    assert_eq!(collision.stats.wmo_groups, 1);
    assert_eq!(collision.stats.wmo_faces, 2);
    let doodads: Vec<u32> = collision
        .sources
        .iter()
        .filter_map(|source| match source {
            TriangleSource::WmoDoodad { doodad, .. } => Some(*doodad),
            _ => None,
        })
        .collect();
    assert_eq!(doodads, vec![1, 1]);
}

#[test]
fn a_doodad_belongs_to_the_lowest_kept_group_whose_reference_list_names_it() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0), (201, 0), (202, 0)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(200, group_with(0x80, &[0]));
    scene.inputs.insert_wmo_group(201, group_with(0x20, &[0]));
    scene.inputs.insert_wmo_group(202, group_with(0x40, &[0]));
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(300, [0.0, 0.0, 0.0])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    scene.add_m2(300, 1.0, 0.0);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let owner = collision.sources.iter().find_map(|source| match source {
        TriangleSource::WmoDoodad {
            group, group_flags, ..
        } => Some((*group, *group_flags)),
        _ => None,
    });
    assert_eq!(owner, Some((1, 0x20)));
}

#[test]
fn doodads_follow_set_zero_the_placement_set_and_the_group_reference_lists() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let build = |doodad_set_of_placement: u16| {
        let mut scene = Scene::new(&[TILE]);
        scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
        scene
            .inputs
            .insert_wmo_group(200, group_with(0, &[0, 1, 3]));
        scene.edit_root(100, |root| {
            root.root.doodads = (0..4)
                .map(|index| doodad_def(300 + index, [0.0, 0.0, 0.0]))
                .collect();
            root.root.doodad_sets = vec![doodad_set(0, 1), doodad_set(1, 1), doodad_set(2, 2)];
        });
        for model in 300..304 {
            scene.add_m2(model, 1.0, 0.0);
        }
        let mut entry = modf_at(5, 100, (cx, cy, 5.0));
        entry.doodad_set = doodad_set_of_placement;
        list_wmo(&mut scene.tiles, TILE, entry);
        let index = scene.index();
        let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
        let doodads: BTreeSet<u32> = collision
            .sources
            .iter()
            .filter_map(|source| match source {
                TriangleSource::WmoDoodad { doodad, .. } => Some(*doodad),
                _ => None,
            })
            .collect();
        doodads.into_iter().collect::<Vec<u32>>()
    };
    assert_eq!(build(0), vec![0]);
    assert_eq!(build(1), vec![0, 1]);
    // Set 2 holds doodads 2 and 3; doodad 2 is not in the reference list, so only 3 and set 0 remain.
    assert_eq!(build(2), vec![0, 3]);
    // A set outside the set count adds nothing and does not fail.
    assert_eq!(build(9), vec![0]);
}

#[test]
fn a_doodad_whose_model_has_no_collision_adds_nothing() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(200, group_with(0, &[0]));
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(301, [0.0, 0.0, 0.0])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    scene.inputs.insert_m2(id(301), m2_without_collision(301));
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.doodads, 0);
    assert_eq!(collision.stats.m2_triangles, 0);
    assert_eq!(collision.stats.wmo_faces, 2);
}

#[test]
fn a_group_instance_emits_only_the_vertices_its_kept_triangles_use() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut group = group_quad(0, 3.0, 0.0);
    group
        .vertices
        .extend([[0.0, 0.0, 500.0], [1.0, 0.0, 500.0]]);
    scene.inputs.insert_wmo_group(200, group);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let wanted = request(TILE, (cx, cy), 10.0, 0.0);
    let collision = gather(&scene.inputs, &index, &wanted).unwrap();
    let bare = Scene::new(&[TILE]);
    let terrain_only = gather(&bare.inputs, &bare.index(), &wanted).unwrap();
    assert!(collision.vertices.iter().all(|vertex| vertex[2] < 100.0));
    assert_eq!(collision.vertices.len() - terrain_only.vertices.len(), 4);
    assert_eq!(model_triangles(&collision).len(), 2);
}

#[test]
fn a_face_outside_the_request_box_is_dropped_and_the_face_id_comes_from_the_group_list() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut group = group_quad(0, 3.0, 0.0);
    group
        .vertices
        .extend([[60.0, 0.0, 0.0], [61.0, 0.0, 0.0], [60.0, 1.0, 0.0]]);
    group.triangles = vec![[0, 1, 2], [4, 5, 6]];
    group.face_ids = vec![3, 8];
    scene.inputs.insert_wmo_group(200, group);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let faces: Vec<u32> = collision
        .sources
        .iter()
        .filter_map(|source| match source {
            TriangleSource::Wmo { face, .. } => Some(*face),
            _ => None,
        })
        .collect();
    assert_eq!(faces, vec![3]);
}

#[test]
fn a_triangle_with_a_corner_outside_the_vertex_list_is_left_out_without_a_panic() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut group = group_quad(0, 3.0, 0.0);
    group.triangles = vec![[0, 1, 99], [0, 2, 3]];
    scene.inputs.insert_wmo_group(200, group);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.wmo_faces, 1);
}

#[test]
fn a_triangle_with_a_non_finite_corner_is_left_out_without_a_panic() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    let mut model = m2_quad(400, 2.0, 0.0);
    if let Some(collision) = model.collision.as_mut() {
        collision.positions[1] = [f32::NAN, 0.0, 0.0];
    }
    scene.inputs.insert_m2(id(400), model);
    list_m2(&mut scene.tiles, TILE, mddf_at(7, 400, (cx, cy, 0.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.m2_triangles, 1);
    assert!(
        collision
            .vertices
            .iter()
            .flatten()
            .all(|value| value.is_finite())
    );
}

#[test]
fn an_m2_triangle_that_disagrees_with_its_stored_normal_is_flipped_and_counted() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    let mut model = m2_quad(400, 2.0, 0.0);
    if let Some(collision) = model.collision.as_mut() {
        collision.triangles.push([0, 1, 2]);
        collision.face_normals = vec![[0.0, 0.0, -1.0], [0.0, 0.0, -1.0], [0.0, 0.0, 1.0]];
    }
    scene.inputs.insert_m2(id(400), model);
    list_m2(&mut scene.tiles, TILE, mddf_at(7, 400, (cx, cy, 0.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.m2_flipped, 2);
    assert_eq!(collision.stats.m2_triangles, 3);
    let facing: Vec<(u32, bool)> = model_triangles(&collision)
        .into_iter()
        .filter_map(|triangle| match collision.sources[triangle] {
            TriangleSource::M2 {
                triangle: model_triangle,
                ..
            } => Some((model_triangle, faces_up(&collision, triangle))),
            _ => None,
        })
        .collect();
    assert_eq!(facing, vec![(0, false), (1, false), (2, true)]);
}

#[test]
fn a_doodad_m2_triangle_that_disagrees_with_its_normal_is_flipped_and_counted() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0x2000)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(200, group_with(0x2000, &[0]));
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(300, [0.0; 3])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    let mut model = m2_quad(300, 1.0, 0.5);
    if let Some(collision) = model.collision.as_mut() {
        collision.triangles.push([0, 1, 2]);
        collision.face_normals = vec![[0.0, 0.0, -1.0], [0.0, 0.0, -1.0], [0.0, 0.0, 1.0]];
    }
    scene.inputs.insert_m2(id(300), model);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.doodads, 1);
    assert_eq!(collision.stats.m2_triangles, 3);
    assert_eq!(collision.stats.m2_flipped, 2);
}

#[test]
fn a_wmo_rotated_half_a_turn_keeps_its_triangles_facing_up() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut entry = modf_at(5, 100, (cx, cy, 5.0));
    entry.rotation_deg = [0.0, 180.0, 0.0];
    list_wmo(&mut scene.tiles, TILE, entry);
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let wmo = model_triangles(&collision);
    assert_eq!(wmo.len(), 2);
    for triangle in wmo {
        assert!(faces_up(&collision, triangle));
    }
}

#[test]
fn a_placement_scale_applies_once_to_the_model_geometry() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_m2(400, 3.0, 0.0);
    let mut entry = mddf_at(7, 400, (cx, cy, 5.0));
    entry.scale = 2.0;
    entry.raw_scale = 2048;
    list_m2(&mut scene.tiles, TILE, entry);
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 20.0, 0.0)).unwrap();
    let deck = model_triangles(&collision);
    let mut max_offset = 0.0_f64;
    for triangle in deck {
        for corner in corners(&collision, triangle) {
            assert_eq!(corner[2], 5.0);
            max_offset = max_offset.max((f64::from(corner[0]) - cx).abs());
        }
    }
    assert!((max_offset - 6.0).abs() < 1e-3, "{max_offset}");
}

#[test]
fn modf_zero_scale_counts_only_a_flagged_record_with_a_stored_scale_of_zero() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let count = |flags: u16, raw_scale: u16| {
        let mut scene = Scene::new(&[TILE]);
        scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
        let mut entry = modf_at(5, 100, (cx, cy, 5.0));
        entry.flags = flags;
        entry.raw_scale = raw_scale;
        list_wmo(&mut scene.tiles, TILE, entry);
        let index = scene.index();
        let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
        collision.stats.modf_zero_scale
    };
    assert_eq!(count(0x4, 0), 1);
    assert_eq!(count(0x4, 2048), 0);
    assert_eq!(count(0, 0), 0);
}

#[test]
fn doodad_sets_clipped_counts_each_set_that_runs_past_the_doodad_list() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let count = |sets: Vec<(u32, u32)>, placement_set: u16| {
        let mut scene = Scene::new(&[TILE]);
        scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
        scene.edit_root(100, |root| {
            root.root.doodads = vec![doodad_def(300, [0.0; 3]), doodad_def(300, [0.0; 3])];
            root.root.doodad_sets = sets
                .into_iter()
                .map(|(start, count)| doodad_set(start, count))
                .collect();
        });
        scene.add_m2(300, 1.0, 0.0);
        let mut entry = modf_at(5, 100, (cx, cy, 5.0));
        entry.doodad_set = placement_set;
        list_wmo(&mut scene.tiles, TILE, entry);
        let index = scene.index();
        let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
        collision.stats.doodad_sets_clipped
    };
    assert_eq!(count(vec![(0, 5)], 0), 1);
    assert_eq!(count(vec![(0, 5), (1, 9)], 1), 2);
    assert_eq!(count(vec![(0, 2), (1, 1)], 1), 0);
    assert_eq!(count(vec![(0, 2)], 4), 0);
    assert_eq!(count(vec![(u32::MAX, u32::MAX)], 0), 1);
}

#[test]
fn doodad_transform_fallbacks_count_the_doodads_read_with_a_bad_rotation_or_scale() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let count = |edit: fn(&mut WmoDoodadDef)| {
        let mut scene = Scene::new(&[TILE]);
        scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
        scene.inputs.insert_wmo_group(200, group_with(0, &[0]));
        scene.edit_root(100, |root| {
            let mut def = doodad_def(300, [0.0; 3]);
            edit(&mut def);
            root.root.doodads = vec![def];
            root.root.doodad_sets = vec![doodad_set(0, 1)];
        });
        scene.add_m2(300, 1.0, 0.0);
        list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
        let index = scene.index();
        let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
        collision.stats.doodad_transform_fallbacks
    };
    assert_eq!(count(|def| def.scale = 0.0), 1);
    assert_eq!(count(|def| def.rotation = [0.0; 4]), 1);
    assert_eq!(count(|_| {}), 0);
}

/// Builds a WMO liquid grid; `nan` gives it one non-finite height.
fn liquid_grid(nan: bool) -> WmoGroupLiquid {
    let mut heights = vec![0.0_f32; 6];
    if nan {
        heights[5] = f32::NAN;
    }
    WmoGroupLiquid::Grid(WmoLiquidGrid {
        verts: [3, 2],
        tiles: [2, 1],
        corner: [0.0; 3],
        heights,
        tile_flags: vec![0, if nan { 0x0F } else { 0 }],
        non_finite_heights: u32::from(nan),
    })
}

/// Gathers one WMO whose groups carry the given `(group flags, has a non-finite height)` and reads the counter.
fn non_finite_liquid_heights(groups: &[(u32, bool)]) -> u32 {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    let ids: Vec<(u32, u32)> = groups
        .iter()
        .enumerate()
        .map(|(position, _)| (200 + u32::try_from(position).unwrap(), 0))
        .collect();
    scene.add_wmo(100, &ids, 3.0, 0.0);
    for ((file_id, _), &(flags, nan)) in ids.iter().zip(groups) {
        let mut group = group_quad(flags, 3.0, 0.0);
        group.liquid = liquid_grid(nan);
        scene.inputs.insert_wmo_group(*file_id, group);
    }
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    collision.stats.wmo_liquid_non_finite_heights
}

#[test]
fn wmo_liquid_non_finite_heights_sum_the_kept_groups_only() {
    assert_eq!(non_finite_liquid_heights(&[(0, true)]), 1);
    assert_eq!(non_finite_liquid_heights(&[(0, false)]), 0);
    assert_eq!(non_finite_liquid_heights(&[(0x80, true)]), 0);
    assert_eq!(non_finite_liquid_heights(&[(0, true), (0, true)]), 2);
    assert_eq!(non_finite_liquid_heights(&[(0, true), (0x80, true)]), 1);
    assert_eq!(non_finite_liquid_heights(&[(0x80, true), (0, true)]), 1);
}

#[test]
fn a_destructible_wmo_is_gathered_like_any_other() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0)], 3.0, 0.0);
    let mut entry = modf_at(5, 100, (cx, cy, 5.0));
    entry.flags = 0x1;
    list_wmo(&mut scene.tiles, TILE, entry);
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    assert_eq!(collision.stats.wmo_faces, 2);
    assert_eq!(collision.placements[0].flags, 0x1);
}

#[test]
fn the_liquid_counters_that_belong_to_the_liquid_track_stay_zero() {
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let mut scene = Scene::new(&[TILE]);
    scene.add_wmo(100, &[(200, 0x1000), (201, 0)], 3.0, 0.0);
    let mut whole_group = group_quad(0x1000, 3.0, 0.0);
    whole_group.liquid = WmoGroupLiquid::WholeGroup;
    scene.inputs.insert_wmo_group(200, whole_group);
    let mut grid_group = group_quad(0, 3.0, 0.0);
    grid_group.liquid = liquid_grid(false);
    scene.inputs.insert_wmo_group(201, grid_group);
    let mut adt = flat_adt(TILE, 1.0);
    set_liquids(&mut adt, vec![full_instance(136, 0, HAZARD_TYPE, 6.0)]);
    scene.inputs.insert(TEST_MAP_ID, TILE, adt);
    list_wmo(&mut scene.tiles, TILE, modf_at(5, 100, (cx, cy, 5.0)));
    let index = scene.index();
    let collision = gather(&scene.inputs, &index, &request(TILE, (cx, cy), 10.0, 0.0)).unwrap();
    let stats = &collision.stats;
    assert_eq!(stats.liquid_floor_group_faces, 0);
    assert_eq!(stats.liquid_floor_placement_faces, 0);
    assert_eq!(stats.liquid_floor_fallbacks, 0);
    assert_eq!(stats.unresolved_wmo_liquids, 0);
    assert_eq!(stats.whole_group_liquids, 0);
}

/// Shuffles a vector in place.
fn shuffle<T>(rng: &mut Xorshift64, items: &mut [T]) {
    for index in (1..items.len()).rev() {
        let bound = u64::try_from(index + 1).expect("a length fits u64");
        let other = usize::try_from(rng.below(bound)).expect("an index fits usize");
        items.swap(index, other);
    }
}

/// Builds a world with duplicates, a conflict, a listing miss, an M2 without collision, an unreadable root and a
/// missing M2, spread over two tiles.
fn permutation_scene(cx: f64, cy: f64) -> Scene {
    let mut scene = Scene::new(&[TILE, EAST]);
    scene.add_wmo(100, &[(200, 0), (201, 0x2000)], 3.0, 0.0);
    scene.inputs.insert_wmo_group(201, group_with(0x2000, &[0]));
    scene.edit_root(100, |root| {
        root.root.doodads = vec![doodad_def(300, [0.0; 3])];
        root.root.doodad_sets = vec![doodad_set(0, 1)];
    });
    scene.add_m2(300, 1.0, 0.0);
    scene.add_m2(400, 2.0, 0.0);
    scene.add_m2(402, 2.0, 0.0);
    scene.inputs.insert_m2(id(401), m2_without_collision(401));
    scene.inputs.fail_wmo_root(id(101), ModelFailure::Encrypted);
    let wmo = modf_at(5, 100, (cx, cy, 5.0));
    list_wmo(&mut scene.tiles, TILE, wmo.clone());
    list_wmo(&mut scene.tiles, EAST, wmo);
    list_wmo(
        &mut scene.tiles,
        EAST,
        modf_at(6, 100, (cx + 8.0, cy - 6.0, 0.0)),
    );
    list_wmo(
        &mut scene.tiles,
        TILE,
        modf_at(10, 101, (cx, cy + 5.0, 0.0)),
    );
    list_m2(
        &mut scene.tiles,
        TILE,
        mddf_at(7, 400, (cx - 9.0, cy + 4.0, 1.0)),
    );
    list_m2(
        &mut scene.tiles,
        EAST,
        mddf_at(7, 400, (cx - 4.0, cy + 4.0, 1.0)),
    );
    list_m2(&mut scene.tiles, TILE, mddf_at(8, 401, (cx, cy, 0.0)));
    list_m2(&mut scene.tiles, EAST, mddf_at(9, 403, (cx, cy, 0.0)));
    let mut scaled = mddf_at(11, 402, (cx + 9.0, cy - 9.0, 0.0));
    list_m2(&mut scene.tiles, TILE, scaled.clone());
    scaled.scale = 2.0;
    scaled.raw_scale = 2048;
    list_m2(&mut scene.tiles, TILE, scaled);
    scene
}

#[test]
fn permuting_the_tile_list_and_the_records_changes_no_result() {
    const SEED: u64 = 0x5EED_0C01;
    const CASES: usize = 200;
    let (cx, cy) = chunk_center(TILE, 8, 8);
    let scene = permutation_scene(cx, cy);
    let boxes = [
        box_around(0.0, 0.0, 100_000.0),
        TILE.bounds(),
        box_around(cx, cy, 12.0),
        box_around(cx - 9.0, cy + 4.0, 1.0),
    ];
    let requests = [
        request(TILE, (cx, cy), 10.0, 20.0),
        request(EAST, (tile_center(EAST).0, tile_center(EAST).1), 10.0, 5.0),
    ];
    let capture = |tiles: &[ObjectTile]| {
        let (index, report) = build_index(tiles, &scene.inputs);
        let rows: Vec<_> = boxes
            .iter()
            .map(|bounds| {
                index
                    .placements_in(bounds)
                    .into_iter()
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .collect();
        let files: Vec<Vec<FileKey>> = requests
            .iter()
            .map(|wanted| index.input_files(wanted).unwrap())
            .collect();
        let gathers: Vec<TileCollision> = requests
            .iter()
            .map(|wanted| gather(&scene.inputs, &index, wanted).unwrap())
            .collect();
        (report, rows, files, gathers)
    };
    let baseline = capture(&scene.tiles);
    assert_eq!(baseline.0.conflicts, vec![7, 11]);
    assert_eq!(baseline.0.duplicates, 3);
    assert!(baseline.0.listing_misses > 0);
    assert!(!baseline.3[0].placements.is_empty());
    let mut rng = Xorshift64::new(SEED);
    for case in 0..CASES {
        let mut tiles = scene.tiles.clone();
        shuffle(&mut rng, &mut tiles);
        for tile in &mut tiles {
            shuffle(&mut rng, &mut tile.wmo);
            shuffle(&mut rng, &mut tile.m2);
        }
        let shuffled = capture(&tiles);
        assert_eq!(shuffled.0, baseline.0, "report (seed {SEED}, case {case})");
        assert_eq!(
            shuffled.1, baseline.1,
            "placements_in (seed {SEED}, case {case})"
        );
        assert_eq!(
            shuffled.2, baseline.2,
            "input_files (seed {SEED}, case {case})"
        );
        assert_eq!(shuffled.3, baseline.3, "gather (seed {SEED}, case {case})");
    }
}
