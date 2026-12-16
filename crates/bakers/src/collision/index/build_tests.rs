//! Behaviour tests of `build_placement_index`, `PlacementIndex::placements_in` and `PlacementIndex::input_files` with
//! model placements. Inputs are synthetic parsed models.

#![allow(
    clippy::float_cmp,
    reason = "positions and heights are compared bit for bit against the same arithmetic"
)]

use std::collections::BTreeSet;

use wowread::wmo_collision::{WmoDoodadDef, WmoDoodadSet};
use wowread::world_frame::{AdtCoord, FileKey, HALF_MAP_YD, ModelRef};

use super::build_placement_index;
use crate::collision::test_support::{
    ModelFailure, RecordingInputs, TEST_MAP_ID, TestInputs, box_around, build_index, doodad_def,
    doodad_set, file_key, list_m2, list_wmo, m2_quad, m2_without_collision, mddf_at, modf_at,
    obj0_key, object_tile, root_key, tile_center, tile_request, wmo_root_input,
};
use crate::collision::{
    CollisionError, CollisionLimits, ListingMiss, PlacementKind, SkipReason, SkippedModel,
    TileRequest, WmoRootInput,
};

/// The first tile of most tests.
const A: AdtCoord = AdtCoord { x: 10, y: 10 };

/// The east neighbour of `A`.
const B: AdtCoord = AdtCoord { x: 11, y: 10 };

/// A tile south-west of `A` whose `(x, y)` order differs from its `(y, x)` order.
const C: AdtCoord = AdtCoord { x: 5, y: 11 };

/// Builds a model reference by `FileDataID`.
fn id(value: u32) -> ModelRef {
    ModelRef::FileDataId(value)
}

/// Builds inputs that hold a square M2 for each id.
fn inputs_with_m2s(ids: &[u32]) -> TestInputs {
    let mut inputs = TestInputs::new();
    for &model in ids {
        inputs.insert_m2(id(model), m2_quad(model, 2.0, 0.0));
    }
    inputs
}

/// Builds a WMO root with doodads and sets.
fn wmo_with_doodads(
    root_id: u32,
    group_ids: &[u32],
    doodads: Vec<WmoDoodadDef>,
    sets: Vec<WmoDoodadSet>,
) -> WmoRootInput {
    let mut root = wmo_root_input(root_id, group_ids, 10.0);
    root.root.doodads = doodads;
    root.root.doodad_sets = sets;
    root
}

/// The whole-map box.
fn whole_map() -> wowread::world_frame::HorizontalBox {
    box_around(0.0, 0.0, 2.0 * HALF_MAP_YD)
}

#[test]
fn one_unique_id_in_two_tiles_is_indexed_once() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    let record = mddf_at(7, 400, (cx, cy, 0.0));
    list_m2(&mut tiles, A, record.clone());
    list_m2(&mut tiles, B, record);
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.placements, 1);
    assert_eq!(report.duplicates, 1);
    assert!(report.conflicts.is_empty());
    assert_eq!(index.placements_in(&whole_map()).len(), 1);
}

#[test]
fn a_conflicting_duplicate_keeps_the_record_of_the_lowest_tile_row_then_column() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(C), object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, C, mddf_at(7, 400, (cx - 50.0, cy, 0.0)));
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.duplicates, 1);
    assert_eq!(report.conflicts, vec![7]);
    let rows = index.placements_in(&whole_map());
    assert_eq!(rows.len(), 1);
    assert!((rows[0].position[0] - cx).abs() < 1e-6, "{:?}", rows[0]);
}

#[test]
fn a_duplicate_that_differs_in_the_model_the_rotation_or_the_scale_is_a_conflict() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400, 401]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    let original = mddf_at(7, 400, (cx, cy, 0.0));
    let mut other_model = original.clone();
    other_model.file_data_id = Some(401);
    let mut other_rotation = mddf_at(8, 400, (cx, cy, 0.0));
    other_rotation.rotation_deg[1] = 30.0;
    let mut other_scale = mddf_at(9, 400, (cx, cy, 0.0));
    other_scale.scale = 2.0;
    list_m2(&mut tiles, A, original);
    list_m2(&mut tiles, A, mddf_at(8, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(9, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, B, other_model);
    list_m2(&mut tiles, B, other_rotation);
    list_m2(&mut tiles, B, other_scale);
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.conflicts, vec![7, 8, 9]);
    assert_eq!(report.duplicates, 3);
}

#[test]
fn a_duplicate_that_differs_only_in_flags_is_not_a_conflict() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    let original = mddf_at(7, 400, (cx, cy, 0.0));
    let mut flagged = original.clone();
    flagged.flags = 0x4;
    list_m2(&mut tiles, A, original);
    list_m2(&mut tiles, B, flagged);
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.duplicates, 1);
    assert!(report.conflicts.is_empty());
}

#[test]
fn a_unique_id_with_several_conflicts_is_listed_once() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B), object_tile(C)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, B, mddf_at(7, 400, (cx + 5.0, cy, 0.0)));
    list_m2(&mut tiles, C, mddf_at(7, 400, (cx + 9.0, cy, 0.0)));
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.conflicts, vec![7]);
    assert_eq!(report.duplicates, 2);
}

#[test]
fn a_wmo_and_an_m2_with_the_same_unique_id_are_two_placements() {
    let (cx, cy) = tile_center(A);
    let mut inputs = inputs_with_m2s(&[400]);
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[], 10.0));
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.placements, 2);
    assert_eq!(report.duplicates, 0);
    let kinds: Vec<PlacementKind> = index
        .placements_in(&whole_map())
        .iter()
        .map(|row| row.kind)
        .collect();
    assert_eq!(kinds, vec![PlacementKind::Wmo, PlacementKind::M2]);
}

#[test]
fn an_m2_without_collision_is_dropped_and_counted() {
    let (cx, cy) = tile_center(A);
    let mut inputs = inputs_with_m2s(&[400]);
    inputs.insert_m2(id(401), m2_without_collision(401));
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 401, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(8, 400, (cx, cy, 0.0)));
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.m2_without_collision, 1);
    assert_eq!(report.placements, 1);
    let rows = index.placements_in(&whole_map());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].unique_id, 8);
}

#[test]
fn a_placement_missing_from_an_overlapped_neighbour_counts_one_listing_miss() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, border_y, 0.0)));
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.listing_misses, 1);
}

#[test]
fn a_placement_listed_by_every_overlapped_tile_has_no_listing_miss() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    let record = mddf_at(7, 400, (cx, border_y, 0.0));
    list_m2(&mut tiles, A, record.clone());
    list_m2(&mut tiles, B, record);
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.listing_misses, 0);
}

#[test]
fn an_overlapped_tile_that_is_not_in_the_map_is_not_a_listing_miss() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, border_y, 0.0)));
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.listing_misses, 0);
}

#[test]
fn a_repeated_tile_is_an_invalid_request() {
    let inputs = TestInputs::new();
    let result = build_placement_index(
        TEST_MAP_ID,
        vec![object_tile(A), object_tile(A)],
        &inputs,
        &CollisionLimits::default(),
    );
    assert!(matches!(
        result,
        Err(CollisionError::InvalidRequest(message)) if message.contains("(10, 10)")
    ));
}

#[test]
fn a_map_without_tiles_builds_an_empty_index() {
    let inputs = TestInputs::new();
    let result = build_placement_index(
        TEST_MAP_ID,
        Vec::new(),
        &inputs,
        &CollisionLimits::default(),
    );
    let (index, report) = result.expect("a map without tiles is a valid request");
    assert_eq!(report.placements, 0);
    assert!(index.placements_in(&whole_map()).is_empty());
    assert!(!index.contains(A));
}

#[test]
fn a_map_without_records_builds_an_index_with_no_placement() {
    let inputs = TestInputs::new();
    let (index, report) = build_index(&[object_tile(A)], &inputs);
    assert_eq!(report.placements, 0);
    assert!(index.placements_in(&whole_map()).is_empty());
    assert!(index.contains(A));
}

#[test]
fn a_wmo_box_covers_the_root_box_and_the_doodads_of_its_sets() {
    let (cx, cy) = tile_center(A);
    let root = wmo_with_doodads(
        100,
        &[200],
        vec![doodad_def(300, [100.0, 0.0, 0.0])],
        vec![doodad_set(0, 1)],
    );
    let mut inputs = inputs_with_m2s(&[300]);
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    assert_eq!(index.placements_in(&box_around(cx, cy, 1.0)).len(), 1);
    assert_eq!(
        index.placements_in(&box_around(cx - 100.0, cy, 1.0)).len(),
        1
    );
    assert!(
        index
            .placements_in(&box_around(cx - 150.0, cy, 1.0))
            .is_empty()
    );
    let rows = index.placements_in(&whole_map());
    let (low, high) = rows[0].collision_bounds;
    assert!((low[0] - (cx - 102.0)).abs() < 1e-6, "{low:?}");
    assert!((high[0] - (cx + 10.0)).abs() < 1e-6, "{high:?}");
}

#[test]
fn a_wmo_box_ignores_doodads_of_sets_the_placement_does_not_use() {
    let (cx, cy) = tile_center(A);
    let root = wmo_with_doodads(
        100,
        &[],
        vec![
            doodad_def(300, [100.0, 0.0, 0.0]),
            doodad_def(300, [300.0, 0.0, 0.0]),
        ],
        vec![doodad_set(0, 1), doodad_set(1, 1)],
    );
    let mut inputs = inputs_with_m2s(&[300]);
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    let mut second = modf_at(8, 100, (cx, cy, 0.0));
    second.doodad_set = 1;
    list_wmo(&mut tiles, A, second);
    let (index, _) = build_index(&tiles, &inputs);
    let far = index.placements_in(&box_around(cx - 300.0, cy, 1.0));
    let ids: Vec<u32> = far.iter().map(|row| row.unique_id).collect();
    assert_eq!(ids, vec![8]);
}

#[test]
fn a_doodad_whose_model_has_no_collision_still_extends_the_box_to_its_origin() {
    let (cx, cy) = tile_center(A);
    let root = wmo_with_doodads(
        100,
        &[],
        vec![doodad_def(301, [100.0, 0.0, 0.0])],
        vec![doodad_set(0, 1)],
    );
    let mut inputs = TestInputs::new();
    inputs.insert_m2(id(301), m2_without_collision(301));
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    assert_eq!(
        index.placements_in(&box_around(cx - 100.0, cy, 0.1)).len(),
        1
    );
    assert!(
        index
            .placements_in(&box_around(cx - 103.0, cy, 0.1))
            .is_empty()
    );
}

#[test]
fn an_unreadable_wmo_root_stays_in_the_index_with_the_stored_box() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.fail_wmo_root(id(100), ModelFailure::Encrypted);
    let mut entry = modf_at(7, 100, (cx, cy, 0.0));
    let east = HALF_MAP_YD - cy;
    let south = HALF_MAP_YD - cx;
    entry.bounds_min = [east - 10.0, 0.0, south - 10.0];
    entry.bounds_max = [east + 10.0, 5.0, south + 10.0];
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, entry);
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(index.placements_in(&box_around(cx + 9.0, cy, 0.5)).len(), 1);
    assert!(
        index
            .placements_in(&box_around(cx + 30.0, cy, 0.5))
            .is_empty()
    );
    let expected = SkippedModel {
        model: id(100),
        reason: SkipReason::Encrypted,
        unique_ids: vec![7],
    };
    assert_eq!(report.skipped_models, vec![expected]);
    assert_eq!(report.placements, 1);
}

#[test]
fn an_unreadable_m2_stays_in_the_index_with_its_position_as_the_box() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.fail_m2(id(400), ModelFailure::Malformed("boom".to_owned()));
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 3.0)));
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(index.placements_in(&box_around(cx, cy, 0.1)).len(), 1);
    assert!(
        index
            .placements_in(&box_around(cx + 1.0, cy, 0.1))
            .is_empty()
    );
    let reason = SkipReason::Unreadable("format error: boom".to_owned());
    let expected = SkippedModel {
        model: id(400),
        reason,
        unique_ids: vec![7],
    };
    assert_eq!(report.skipped_models, vec![expected]);
}

#[test]
fn skipped_models_are_sorted_by_model_with_sorted_unique_ids() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.fail_m2(id(300), ModelFailure::Missing);
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(9, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(3, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(5, 300, (cx, cy, 0.0)));
    let mut by_path = mddf_at(1, 400, (cx, cy, 0.0));
    by_path.file_data_id = None;
    by_path.name_path = Some("world/test.m2".to_owned());
    list_m2(&mut tiles, A, by_path);
    let (_, report) = build_index(&tiles, &inputs);
    let listed: Vec<(ModelRef, Vec<u32>)> = report
        .skipped_models
        .iter()
        .map(|skipped| (skipped.model.clone(), skipped.unique_ids.clone()))
        .collect();
    let expected = vec![
        (id(300), vec![5]),
        (id(400), vec![3, 9]),
        (ModelRef::Path("world/test.m2".to_owned()), vec![1]),
    ];
    assert_eq!(listed, expected);
    assert!(
        report
            .skipped_models
            .iter()
            .all(|skipped| skipped.reason == SkipReason::Missing)
    );
}

#[test]
fn a_record_with_neither_an_id_nor_a_path_is_skipped_as_missing() {
    let (cx, cy) = tile_center(A);
    let inputs = TestInputs::new();
    let mut entry = mddf_at(7, 400, (cx, cy, 0.0));
    entry.file_data_id = None;
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, entry);
    let (_, report) = build_index(&tiles, &inputs);
    let expected = SkippedModel {
        model: ModelRef::Path(String::new()),
        reason: SkipReason::Missing,
        unique_ids: vec![7],
    };
    assert_eq!(report.skipped_models, vec![expected]);
}

#[test]
fn a_parse_limit_fails_the_build_and_names_the_tile_of_the_record() {
    let (cx, cy) = tile_center(B);
    let mut inputs = TestInputs::new();
    inputs.fail_m2(
        id(400),
        ModelFailure::OverLimit {
            what: "m2 collision indices",
            value: 2_000_000,
            limit: 1_048_576,
        },
    );
    let mut tiles = vec![object_tile(A), object_tile(B)];
    list_m2(&mut tiles, B, mddf_at(7, 400, (cx, cy, 0.0)));
    let result = build_placement_index(TEST_MAP_ID, tiles, &inputs, &CollisionLimits::default());
    assert!(matches!(
        result,
        Err(CollisionError::LimitExceeded {
            tile,
            what: "m2 collision indices",
            value: 2_000_000,
            limit: 1_048_576,
        }) if tile == B
    ));
}

#[test]
fn flag_0x80_and_a_destructible_flag_are_counted_and_indexed() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[], 10.0));
    let mut tiles = vec![object_tile(A)];
    let mut destructible = modf_at(7, 100, (cx, cy, 0.0));
    destructible.flags = 0x1;
    let mut flagged = modf_at(8, 100, (cx, cy, 0.0));
    flagged.flags = 0x80;
    list_wmo(&mut tiles, A, destructible);
    list_wmo(&mut tiles, A, flagged);
    list_wmo(&mut tiles, A, modf_at(9, 100, (cx, cy, 0.0)));
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.modf_flag_0x80, 1);
    assert_eq!(report.placements, 3);
    assert_eq!(index.placements_in(&whole_map()).len(), 3);
}

#[test]
fn a_doodad_set_outside_the_model_sets_is_counted_and_a_valid_one_is_not() {
    let (cx, cy) = tile_center(A);
    let root = wmo_with_doodads(
        100,
        &[],
        Vec::new(),
        vec![doodad_set(0, 0), doodad_set(0, 0)],
    );
    let mut inputs = TestInputs::new();
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A)];
    let mut out_of_range = modf_at(7, 100, (cx, cy, 0.0));
    out_of_range.doodad_set = 2;
    let mut valid = modf_at(8, 100, (cx, cy, 0.0));
    valid.doodad_set = 1;
    list_wmo(&mut tiles, A, out_of_range);
    list_wmo(&mut tiles, A, valid);
    list_wmo(&mut tiles, A, modf_at(9, 100, (cx, cy, 0.0)));
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(report.doodad_set_out_of_range, 1);
}

#[test]
fn wmo_rows_carry_the_inputs_of_the_display_height_rule() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[], 10.0));
    let mut entry = modf_at(7, 100, (cx, cy, 55.0));
    let east = HALF_MAP_YD - cy;
    let south = HALF_MAP_YD - cx;
    entry.bounds_min = [east, 3.0, south];
    entry.bounds_max = [east + 260.0, 77.0, south + 40.0];
    entry.flags = 0x4;
    entry.raw_scale = 2048;
    entry.scale = 2.0;
    entry.doodad_set = 0;
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, entry);
    let (index, _) = build_index(&tiles, &inputs);
    let rows = index.placements_in(&whole_map());
    let row = rows[0];
    assert_eq!(row.kind, PlacementKind::Wmo);
    assert_eq!(row.file_id, 100);
    assert_eq!(row.position[2], 55.0);
    assert!((row.position[0] - cx).abs() < 1e-9 && (row.position[1] - cy).abs() < 1e-9);
    let (low, high) = row.stored_bounds.expect("a WMO row has its stored box");
    assert_eq!(high[2], 77.0);
    assert_eq!(low[2], 3.0);
    assert!((high[1] - low[1] - 260.0).abs() < 1e-9);
    assert!((high[0] - low[0] - 40.0).abs() < 1e-9);
    assert_eq!(row.stored_extent_yd, Some(260.0));
    assert_eq!((row.raw_scale, row.flags, row.scale), (2048, 0x4, 2.0));
}

#[test]
fn m2_rows_have_no_stored_box_and_the_rows_are_sorted_by_kind_then_unique_id() {
    let (cx, cy) = tile_center(A);
    let mut inputs = inputs_with_m2s(&[400]);
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[], 10.0));
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(30, 100, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(2, 400, (cx, cy, 0.0)));
    list_wmo(&mut tiles, A, modf_at(5, 100, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let rows = index.placements_in(&whole_map());
    let order: Vec<(PlacementKind, u32)> =
        rows.iter().map(|row| (row.kind, row.unique_id)).collect();
    assert_eq!(
        order,
        vec![
            (PlacementKind::Wmo, 5),
            (PlacementKind::Wmo, 30),
            (PlacementKind::M2, 2)
        ]
    );
    let m2_row = rows[2];
    assert_eq!(m2_row.stored_bounds, None);
    assert_eq!(m2_row.stored_extent_yd, None);
    assert_eq!(m2_row.doodad_set, 0);
    assert_eq!(m2_row.file_id, 400);
}

#[test]
fn a_box_that_only_touches_a_placement_finds_it_and_a_gap_does_not() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let row_bounds = index.placements_in(&whole_map())[0].collision_bounds;
    let (low, high) = row_bounds;
    let touching = wowread::world_frame::HorizontalBox {
        min_x: high[0],
        min_y: low[1],
        max_x: high[0] + 5.0,
        max_y: high[1],
    };
    let apart = wowread::world_frame::HorizontalBox {
        min_x: high[0] + 0.001,
        ..touching
    };
    assert_eq!(index.placements_in(&touching).len(), 1);
    assert!(index.placements_in(&apart).is_empty());
}

#[test]
fn a_placement_across_a_tile_border_is_found_from_a_box_in_either_tile() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, border_y, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    assert_eq!(index.placements_in(&A.bounds()).len(), 1);
    assert_eq!(index.placements_in(&B.bounds()).len(), 1);
}

#[test]
fn a_placement_ending_exactly_on_a_tile_border_is_found_from_the_next_tile() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    // The square reaches 2 yd to each side; centre it so its low-y edge sits on the border.
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, border_y + 2.0, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    assert_eq!(index.placements_in(&B.bounds()).len(), 1);
}

#[test]
fn placements_with_non_finite_values_do_not_panic_and_fall_back_to_their_position() {
    let (cx, cy) = tile_center(A);
    let mut inputs = inputs_with_m2s(&[400]);
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[], 10.0));
    let mut tiles = vec![object_tile(A)];
    let mut nan_position = mddf_at(7, 400, (cx, cy, 0.0));
    nan_position.position = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY];
    let mut nan_scale = modf_at(8, 100, (cx, cy, 0.0));
    nan_scale.scale = f64::NAN;
    list_m2(&mut tiles, A, nan_position);
    list_wmo(&mut tiles, A, nan_scale);
    let (index, report) = build_index(&tiles, &inputs);
    assert_eq!(report.placements, 2);
    let found_rows = index.placements_in(&whole_map());
    let found: Vec<u32> = found_rows.iter().map(|row| row.unique_id).collect();
    assert_eq!(found, vec![8]);
    let fallback = found_rows[0];
    assert!(fallback.position.iter().all(|value| value.is_finite()));
    assert_eq!(
        fallback.collision_bounds,
        (fallback.position, fallback.position)
    );
}

#[test]
fn the_input_files_of_a_request_list_roots_groups_and_the_doodad_models_of_the_two_sets() {
    let (cx, cy) = tile_center(A);
    let root = wmo_with_doodads(
        100,
        &[200, 201],
        vec![
            doodad_def(300, [0.0, 0.0, 0.0]),
            doodad_def(301, [0.0, 0.0, 0.0]),
            doodad_def(302, [0.0, 0.0, 0.0]),
        ],
        vec![doodad_set(0, 1), doodad_set(1, 1), doodad_set(2, 1)],
    );
    let mut inputs = inputs_with_m2s(&[300, 301, 302, 400]);
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A)];
    let mut entry = modf_at(7, 100, (cx, cy, 0.0));
    entry.doodad_set = 1;
    list_wmo(&mut tiles, A, entry);
    list_m2(&mut tiles, A, mddf_at(9, 400, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let files = index.input_files(&tile_request(A, 0.0)).unwrap();
    let mut expected = vec![
        root_key(A),
        obj0_key(A),
        file_key(100),
        file_key(200),
        file_key(201),
        file_key(300),
        file_key(301),
        file_key(400),
    ];
    expected.sort();
    assert_eq!(files, expected);
}

#[test]
fn a_model_shared_by_two_placements_is_listed_once_in_the_input_files() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(8, 400, (cx + 1.0, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let files = index.input_files(&tile_request(A, 0.0)).unwrap();
    let shared = files.iter().filter(|&&key| key == file_key(400)).count();
    assert_eq!(shared, 1);
    let mut expected = files.clone();
    expected.sort();
    expected.dedup();
    assert_eq!(files, expected);
}

#[test]
fn a_placement_outside_the_request_box_is_listed_only_when_the_border_reaches_it() {
    let (cx, cy) = tile_center(A);
    let inputs = inputs_with_m2s(&[400, 401]);
    let mut tiles = vec![object_tile(A)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, cy, 0.0)));
    list_m2(&mut tiles, A, mddf_at(8, 401, (cx + 100.0, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let request = |border_yd: f64| TileRequest {
        core: box_around(cx, cy, 10.0),
        ..tile_request(A, border_yd)
    };
    let near = index.input_files(&request(0.0)).unwrap();
    assert!(near.contains(&file_key(400)));
    assert!(!near.contains(&file_key(401)));
    let wide = index.input_files(&request(100.0)).unwrap();
    assert!(wide.contains(&file_key(401)));
}

#[test]
fn an_unreadable_group_key_is_listed_and_the_build_reads_no_group() {
    let (cx, cy) = tile_center(A);
    let mut inputs = TestInputs::new();
    inputs.insert_wmo_root(id(100), wmo_root_input(100, &[200, 201], 10.0));
    inputs.fail_wmo_group(200, ModelFailure::Malformed("boom".to_owned()));
    let recording = RecordingInputs::new(inputs);
    let mut tiles = vec![object_tile(A)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    let (index, report) = build_index(&tiles, &recording);
    let files = index.input_files(&tile_request(A, 0.0)).unwrap();
    assert!(files.contains(&file_key(200)));
    assert!(files.contains(&file_key(201)));
    assert_eq!(recording.seen_keys(), vec![file_key(100)]);
    assert!(report.skipped_models.is_empty());
}

#[test]
fn changing_one_group_key_changes_only_that_entry_of_the_list() {
    let (cx, cy) = tile_center(A);
    let list_for = |second_group: FileKey| {
        let mut root = wmo_root_input(100, &[200, 201], 10.0);
        root.group_files[1] = Some(second_group);
        let mut inputs = TestInputs::new();
        inputs.insert_wmo_root(id(100), root);
        let mut tiles = vec![object_tile(A)];
        list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
        let (index, _) = build_index(&tiles, &inputs);
        index.input_files(&tile_request(A, 0.0)).unwrap()
    };
    let before = list_for(file_key(201));
    let after = list_for(file_key(999));
    let before_set: BTreeSet<FileKey> = before.iter().copied().collect();
    let after_set: BTreeSet<FileKey> = after.iter().copied().collect();
    let removed: Vec<FileKey> = before_set.difference(&after_set).copied().collect();
    let added: Vec<FileKey> = after_set.difference(&before_set).copied().collect();
    assert_eq!(removed, vec![file_key(201)]);
    assert_eq!(added, vec![file_key(999)]);
    assert_eq!(before.len(), after.len());
}

#[test]
fn a_listing_miss_names_the_placement_and_the_cell_that_does_not_list_it() {
    let (cx, _) = tile_center(A);
    let border_y = A.bounds().min_y;
    let inputs = inputs_with_m2s(&[400]);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    list_m2(&mut tiles, A, mddf_at(7, 400, (cx, border_y, 0.0)));
    let (_, report) = build_index(&tiles, &inputs);
    assert_eq!(
        report.listing_miss_records,
        vec![ListingMiss {
            kind: PlacementKind::M2,
            unique_id: 7,
            file_id: 400,
            cell: B,
        }]
    );
    assert_eq!(report.listing_misses, 1);
}

#[test]
fn a_wmo_whose_group_box_reaches_a_tile_its_root_box_does_not_is_found_there() {
    let (cx, cy) = tile_center(A);
    let mut root = wmo_root_input(100, &[200], 10.0);
    root.root.groups[0].bounds = ([-1500.0; 3], [1500.0; 3]);
    let mut inputs = TestInputs::new();
    inputs.insert_wmo_root(id(100), root);
    let mut tiles = vec![object_tile(A), object_tile(B)];
    list_wmo(&mut tiles, A, modf_at(7, 100, (cx, cy, 0.0)));
    let (index, _) = build_index(&tiles, &inputs);
    let far = index.placements_in(&B.bounds());
    assert_eq!(far.len(), 1);
    assert_eq!(far[0].unique_id, 7);
}
