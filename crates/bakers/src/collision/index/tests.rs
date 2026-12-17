//! Behaviour tests of `PlacementIndex` through its public contract.

use wowread::m2::MddfEntry;
use wowread::wmo::ModfEntry;
use wowread::world_frame::{AdtCoord, FileKey, TILE_YD};

use super::{ObjectTile, PlacementIndex};
use crate::collision::CollisionError;
use crate::collision::test_support::{
    TEST_MAP_ID, file_key, obj0_key, root_key, terrain_index, tile_request,
};

/// Builds a terrain-only entry.
fn plain_tile(tile: AdtCoord) -> ObjectTile {
    ObjectTile {
        tile,
        root: root_key(tile),
        obj0: Some(obj0_key(tile)),
        wmo: Vec::new(),
        m2: Vec::new(),
    }
}

/// Builds a synthetic `MODF` record.
fn modf_entry() -> ModfEntry {
    ModfEntry {
        file_data_id: Some(1),
        name_path: None,
        unique_id: 7,
        position: [0.0; 3],
        rotation_deg: [0.0; 3],
        bounds_min: [0.0; 3],
        bounds_max: [1.0; 3],
        scale: 1.0,
        raw_scale: 0,
        flags: 0,
        doodad_set: 0,
        name_set: 0,
    }
}

/// Builds a synthetic `MDDF` record.
fn mddf_entry() -> MddfEntry {
    MddfEntry {
        file_data_id: Some(2),
        name_path: None,
        unique_id: 8,
        position: [0.0; 3],
        rotation_deg: [0.0; 3],
        scale: 1.0,
        raw_scale: 0,
        flags: 0,
    }
}

/// Reads the message of an `InvalidRequest`.
fn invalid_message<T: std::fmt::Debug>(result: Result<T, CollisionError>) -> String {
    match result {
        Err(CollisionError::InvalidRequest(message)) => message,
        other => panic!("expected InvalidRequest, got {other:?}"),
    }
}

#[test]
fn a_tile_with_a_modf_record_is_rejected() {
    let tile = AdtCoord { x: 3, y: 4 };
    let mut entry = plain_tile(tile);
    entry.wmo.push(modf_entry());
    let message = invalid_message(PlacementIndex::from_tile_keys(TEST_MAP_ID, &[entry]));
    assert!(message.contains("(3, 4)"), "{message}");
}

#[test]
fn a_tile_with_an_mddf_record_is_rejected() {
    let mut entry = plain_tile(AdtCoord { x: 3, y: 4 });
    entry.m2.push(mddf_entry());
    let result = PlacementIndex::from_tile_keys(TEST_MAP_ID, &[entry]);
    assert!(matches!(result, Err(CollisionError::InvalidRequest(_))));
}

#[test]
fn a_repeated_tile_is_rejected() {
    let tile = AdtCoord { x: 3, y: 4 };
    let result = PlacementIndex::from_tile_keys(TEST_MAP_ID, &[plain_tile(tile), plain_tile(tile)]);
    assert!(invalid_message(result).contains("more than once"));
}

#[test]
fn every_problem_of_the_tile_list_is_reported_together() {
    let first = AdtCoord { x: 3, y: 4 };
    let second = AdtCoord { x: 5, y: 6 };
    let mut with_records = plain_tile(second);
    with_records.wmo.push(modf_entry());
    let tiles = [plain_tile(first), plain_tile(first), with_records];
    let message = invalid_message(PlacementIndex::from_tile_keys(TEST_MAP_ID, &tiles));
    assert!(message.contains("(3, 4)"), "{message}");
    assert!(message.contains("(5, 6)"), "{message}");
}

#[test]
fn an_empty_tile_list_builds_an_empty_index() {
    let index = PlacementIndex::from_tile_keys(TEST_MAP_ID, &[]).unwrap();
    let tile = AdtCoord { x: 3, y: 4 };
    let result = index.input_files(&tile_request(tile, 0.0));
    assert!(invalid_message(result).contains("not in the index"));
}

#[test]
fn an_interior_tile_lists_nine_roots_and_nine_obj0_keys() {
    let tile = AdtCoord { x: 20, y: 20 };
    let mut tiles = vec![tile];
    tiles.extend(tile.neighbours());
    let index = terrain_index(&tiles);
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    assert_eq!(files.len(), 18);
    for covered in &tiles {
        assert!(files.contains(&root_key(*covered)));
        assert!(files.contains(&obj0_key(*covered)));
    }
}

#[test]
fn files_are_sorted_by_file_id_then_content_key() {
    let tile = AdtCoord { x: 20, y: 20 };
    let mut tiles = vec![tile];
    tiles.extend(tile.neighbours());
    let index = terrain_index(&tiles);
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    let mut sorted = files.clone();
    sorted.sort();
    assert_eq!(files, sorted);
    assert!(
        files
            .windows(2)
            .all(|pair| pair[0].file_id < pair[1].file_id)
    );
}

#[test]
fn a_corner_tile_lists_only_the_tiles_that_exist() {
    let tile = AdtCoord { x: 0, y: 0 };
    let mut tiles = vec![tile];
    tiles.extend(tile.neighbours());
    let index = terrain_index(&tiles);
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    assert_eq!(files.len(), 8);
}

#[test]
fn tiles_further_than_one_step_are_not_listed() {
    let tile = AdtCoord { x: 20, y: 20 };
    let far = AdtCoord { x: 22, y: 20 };
    let index = terrain_index(&[tile, far]);
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    assert_eq!(files, vec![root_key(tile), obj0_key(tile)]);
}

#[test]
fn a_tile_without_obj0_lists_only_its_root() {
    let tile = AdtCoord { x: 20, y: 20 };
    let mut entry = plain_tile(tile);
    entry.obj0 = None;
    let index = PlacementIndex::from_tile_keys(TEST_MAP_ID, &[entry]).unwrap();
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    assert_eq!(files, vec![root_key(tile)]);
}

#[test]
fn a_key_shared_by_two_tiles_is_listed_once() {
    let tile = AdtCoord { x: 20, y: 20 };
    let next = AdtCoord { x: 21, y: 20 };
    let shared: FileKey = file_key(77);
    let mut first = plain_tile(tile);
    first.obj0 = Some(shared);
    let mut second = plain_tile(next);
    second.obj0 = Some(shared);
    let index = PlacementIndex::from_tile_keys(TEST_MAP_ID, &[first, second]).unwrap();
    let files = index.input_files(&tile_request(tile, 0.0)).unwrap();
    assert_eq!(files.iter().filter(|key| **key == shared).count(), 1);
    assert_eq!(files.len(), 3);
}

#[test]
fn the_list_does_not_depend_on_the_border() {
    let tile = AdtCoord { x: 20, y: 20 };
    let mut tiles = vec![tile];
    tiles.extend(tile.neighbours());
    let index = terrain_index(&tiles);
    let narrow = index.input_files(&tile_request(tile, 0.0)).unwrap();
    let wide = index.input_files(&tile_request(tile, TILE_YD)).unwrap();
    assert_eq!(narrow, wide);
}

#[test]
fn a_tile_that_is_not_in_the_index_is_invalid() {
    let index = terrain_index(&[AdtCoord { x: 20, y: 20 }]);
    let request = tile_request(AdtCoord { x: 30, y: 30 }, 0.0);
    assert!(invalid_message(index.input_files(&request)).contains("(30, 30)"));
}

#[test]
fn a_map_id_that_differs_is_invalid() {
    let tile = AdtCoord { x: 20, y: 20 };
    let index = terrain_index(&[tile]);
    let mut request = tile_request(tile, 0.0);
    request.map_id += 1;
    assert!(invalid_message(index.input_files(&request)).contains("map id"));
}

#[test]
fn a_bad_border_is_invalid() {
    let tile = AdtCoord { x: 20, y: 20 };
    let index = terrain_index(&[tile]);
    for border in [-1.0, f64::NAN, f64::INFINITY, TILE_YD + 1.0] {
        let request = tile_request(tile, border);
        assert!(
            invalid_message(index.input_files(&request)).contains("border"),
            "border {border}"
        );
    }
}

#[test]
fn borders_of_zero_and_one_tile_are_accepted() {
    let tile = AdtCoord { x: 20, y: 20 };
    let index = terrain_index(&[tile]);
    assert!(index.input_files(&tile_request(tile, 0.0)).is_ok());
    assert!(index.input_files(&tile_request(tile, TILE_YD)).is_ok());
}
