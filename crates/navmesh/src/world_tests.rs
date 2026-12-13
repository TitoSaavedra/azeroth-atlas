//! Tests of the world: generation guards, the context rules of the reader, the lifecycle of an ADT and the checks of
//! a world spec. Every world is built from synthetic floors baked in the test, never from game data.

use std::sync::OnceLock;

use crate::bake::{AdtBake, AdtStats, SubtileBlob, SubtileStats};
use crate::dnav::test_support::tile_with_polys;
use crate::error::NavError;
use crate::frame::{AdtKey, BakeBox, SubtileKey, TILE_YD};
use crate::islands::IslandTable;
use crate::settings::{NavSettings, SettingsRule};
use crate::testkit::{self, HalfIndoor};
use crate::wnav::{encode_wnav, parse_wnav};
use crate::world::{Generation, NavWorld, WorldSpec};

/// The map of the fixtures.
const MAP: u32 = 7;

/// Settings of the fixtures: agent radius 1, four sub-tiles per edge, no indoor bits.
fn settings_a() -> NavSettings {
    testkit::settings(1)
}

/// Settings with another agent radius, so another settings hash.
fn settings_b() -> NavSettings {
    testkit::settings(2)
}

/// The first ADT of the fixtures.
fn adt_a() -> AdtKey {
    AdtKey { ax: 32, ay: 32 }
}

/// The second ADT of the fixtures, east of the first.
fn adt_b() -> AdtKey {
    AdtKey { ax: 33, ay: 32 }
}

/// The file of the first ADT: a floor over its first two sub-tiles of the first row.
fn file_a() -> &'static [u8] {
    static FILE: OnceLock<Vec<u8>> = OnceLock::new();
    FILE.get_or_init(|| testkit::wnav_file(MAP, adt_a(), &[(0, 0), (1, 0)], &settings_a(), None))
}

/// The file of the second ADT: a floor over its first sub-tile.
fn file_b() -> &'static [u8] {
    static FILE: OnceLock<Vec<u8>> = OnceLock::new();
    FILE.get_or_init(|| testkit::wnav_file(MAP, adt_b(), &[(0, 0)], &settings_a(), None))
}

/// A world of the first ADT of the fixtures.
fn world_a() -> NavWorld {
    NavWorld::new(testkit::world_spec(
        &settings_a(),
        MAP,
        &[(adt_a(), file_a())],
    ))
    .unwrap()
}

/// A world of both ADTs of the fixtures.
fn world_ab() -> NavWorld {
    let files = [(adt_a(), file_a()), (adt_b(), file_b())];
    NavWorld::new(testkit::world_spec(&settings_a(), MAP, &files)).unwrap()
}

/// A world of the first ADT that records `served` as the file of the ADT.
fn world_serving(settings: &NavSettings, map_id: u32, served: &[u8]) -> NavWorld {
    let spec = testkit::spec_serving(settings, map_id, adt_a(), file_a(), served);
    NavWorld::new(spec).unwrap()
}

/// A world that knows `adts` and holds no file.
fn world_listing(adts: &[AdtKey]) -> NavWorld {
    NavWorld::new(testkit::listing_spec(&settings_a(), adts)).unwrap()
}

#[test]
fn bytes_baked_with_other_settings_are_refused() {
    let other = testkit::wnav_file(MAP, adt_a(), &[(0, 0)], &settings_b(), None);
    let world = world_serving(&settings_a(), MAP, &other);
    let refused = world.prepare(adt_a(), other).unwrap_err();
    assert!(matches!(refused, NavError::SettingsMismatch), "{refused:?}");
}

#[test]
fn bytes_baked_with_another_sub_tile_count_are_refused() {
    let eight = NavSettings {
        subtiles_per_adt: 8,
        ..settings_a()
    };
    let other = testkit::wnav_file(MAP, adt_a(), &[(0, 0)], &eight, None);
    let world = world_serving(&settings_a(), MAP, &other);
    let refused = world.prepare(adt_a(), other).unwrap_err();
    assert!(matches!(refused, NavError::SettingsMismatch), "{refused:?}");
}

#[test]
fn bytes_that_differ_from_the_recorded_hash_are_refused() {
    let world = world_a();
    let mut changed = file_a().to_vec();
    let last = changed.len() - 1;
    changed[last] ^= 1;
    let refused = world.prepare(adt_a(), changed).unwrap_err();
    assert!(
        matches!(refused, NavError::HashMismatch { adt } if adt == adt_a()),
        "{refused:?}"
    );
}

#[test]
fn bytes_of_another_adt_are_refused_by_hash() {
    let world = world_ab();
    let refused = world.prepare(adt_a(), file_b().to_vec()).unwrap_err();
    assert!(
        matches!(refused, NavError::HashMismatch { .. }),
        "{refused:?}"
    );
}

#[test]
fn unload_and_reload_of_the_same_bytes_restore_the_resident_bytes() {
    let mut world = world_a();
    let first = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    world.commit(first).unwrap();
    let resident = world.resident_bytes();
    assert!(resident > 0);

    let freed = world.unload(adt_a()).unwrap();
    assert_eq!(freed, resident);
    assert_eq!(world.resident_bytes(), 0);

    let again = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    world.commit(again).unwrap();
    assert_eq!(world.resident_bytes(), resident);
}

#[test]
fn a_file_of_another_map_is_refused() {
    let other = testkit::wnav_file(MAP + 1, adt_a(), &[(0, 0)], &settings_a(), None);
    let world = world_serving(&settings_a(), MAP, &other);
    let refused = world.prepare(adt_a(), other).unwrap_err();
    assert!(matches!(refused, NavError::WrongMap), "{refused:?}");
}

#[test]
fn a_file_of_another_adt_is_refused() {
    let world = NavWorld::new(testkit::spec_serving(
        &settings_a(),
        MAP,
        adt_a(),
        file_b(),
        file_b(),
    ))
    .unwrap();
    let refused = world.prepare(adt_a(), file_b().to_vec()).unwrap_err();
    assert!(matches!(refused, NavError::WrongAdt), "{refused:?}");
}

/// The error of preparing `served` as the file of the first ADT of a world that records it.
fn prepare_error(served: Vec<u8>) -> NavError {
    let world = world_serving(&settings_a(), MAP, &served);
    world.prepare(adt_a(), served).unwrap_err()
}

#[test]
fn a_structurally_broken_file_surfaces_the_parse_error() {
    let mut bad_magic = file_a().to_vec();
    bad_magic[0] = b'X';
    assert!(matches!(prepare_error(bad_magic), NavError::BadMagic));

    let mut bad_version = file_a().to_vec();
    bad_version[4] = 2;
    assert!(matches!(
        prepare_error(bad_version),
        NavError::UnsupportedVersion(2)
    ));

    let short = file_a()[..40].to_vec();
    assert!(matches!(prepare_error(short), NavError::Truncated));

    let mut trailing = file_a().to_vec();
    trailing.extend_from_slice(&[0; 4]);
    assert!(matches!(
        prepare_error(trailing),
        NavError::BadLayout("trailing bytes")
    ));
}

#[test]
fn a_tile_at_other_detour_coordinates_than_its_record_is_refused() {
    let parsed = parse_wnav(file_a()).unwrap();
    let dnav = parsed.records[0].dnav;
    let offset = file_a()
        .windows(dnav.len())
        .position(|window| window == dnav)
        .unwrap();
    // The tile column is the i32 at byte 8 of the tile header.
    let mut moved = file_a().to_vec();
    moved[offset + 8..offset + 12].copy_from_slice(&0i32.to_le_bytes());
    assert!(matches!(
        prepare_error(moved),
        NavError::BadLayout("dnav tile coordinates")
    ));
}

/// The file of one sub-tile whose tile is all zeros, which the format check accepts and the library rejects.
fn zero_tile_file() -> Vec<u8> {
    let key = SubtileKey {
        adt: adt_a(),
        sc: 0,
        sr: 0,
    };
    let (x, y) = key.detour_tile(4).unwrap();
    let blob = SubtileBlob {
        sc: 0,
        sr: 0,
        z_min: 1.0,
        z_max: 4.0,
        polys: 3,
        dnav: tile_with_polys(x, y, 3),
        indoor: None,
        stats: SubtileStats::default(),
    };
    let bake = AdtBake {
        map_id: MAP,
        adt: adt_a(),
        k: 4,
        subtiles: vec![blob],
        links: Vec::new(),
        stats: AdtStats {
            polys: 3,
            ..AdtStats::default()
        },
    };
    encode_wnav(&bake, &settings_a(), [0; 16]).unwrap()
}

#[test]
fn a_tile_the_library_rejects_is_a_library_error() {
    let refused = prepare_error(zero_tile_file());
    assert!(
        matches!(
            refused,
            NavError::Library {
                op: "prepare_tile",
                ..
            }
        ),
        "{refused:?}"
    );
}

#[test]
fn an_adt_outside_the_generation_is_not_known() {
    let world = world_a();
    let refused = world.prepare(adt_b(), file_b().to_vec()).unwrap_err();
    assert!(matches!(refused, NavError::NotKnown(adt) if adt == adt_b()));
}

#[test]
fn a_prepared_adt_reports_its_file_and_resident_bytes() {
    let world = world_a();
    let prepared = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    assert_eq!(prepared.adt(), adt_a());
    assert_eq!(prepared.file_bytes(), file_a().len());
    assert!(prepared.resident_bytes() > 0);
}

#[test]
fn committing_twice_is_refused() {
    let mut world = world_a();
    let first = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    let second = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    world.commit(first).unwrap();
    let refused = world.commit(second).unwrap_err();
    assert!(matches!(refused, NavError::AlreadyResident(adt) if adt == adt_a()));
}

#[test]
fn unloading_an_adt_that_is_not_resident_is_refused() {
    let mut world = world_a();
    let known = world.unload(adt_a()).unwrap_err();
    assert!(matches!(known, NavError::NotResident(adt) if adt == adt_a()));
    let unknown = world.unload(adt_b()).unwrap_err();
    assert!(matches!(unknown, NavError::NotResident(adt) if adt == adt_b()));
}

#[test]
fn a_prepared_adt_of_another_world_is_refused() {
    let spec = testkit::world_spec(&settings_a(), MAP, &[(adt_a(), file_a())]);
    let mut first = NavWorld::new(spec.clone()).unwrap();
    let second = NavWorld::new(spec).unwrap();
    let prepared = second.prepare(adt_a(), file_a().to_vec()).unwrap();
    let refused = first.commit(prepared).unwrap_err();
    assert!(matches!(refused, NavError::ForeignPrepared));
    assert!(!first.is_resident(adt_a()));
}

#[test]
fn resident_bytes_grow_on_commit_and_return_to_zero_after_unload() {
    let mut world = world_ab();
    assert_eq!(world.resident_bytes(), 0);
    let prepared_a = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    let prepared_b = world.prepare(adt_b(), file_b().to_vec()).unwrap();
    let (bytes_a, bytes_b) = (prepared_a.resident_bytes(), prepared_b.resident_bytes());

    world.commit(prepared_a).unwrap();
    assert_eq!(world.resident_bytes(), bytes_a);
    world.commit(prepared_b).unwrap();
    assert_eq!(world.resident_bytes(), bytes_a + bytes_b);

    assert_eq!(world.unload(adt_a()).unwrap(), bytes_a);
    assert_eq!(world.resident_bytes(), bytes_b);
    assert_eq!(world.unload(adt_b()).unwrap(), bytes_b);
    assert_eq!(world.resident_bytes(), 0);
}

#[test]
fn the_lists_of_a_world_are_sorted() {
    let spec_order = [adt_b(), AdtKey { ax: 10, ay: 50 }, adt_a()];
    let world = world_listing(&spec_order);
    let sorted = [AdtKey { ax: 10, ay: 50 }, adt_a(), adt_b()];
    assert_eq!(world.known_adts(), sorted);
    assert!(world.resident_adts().is_empty());

    let mut loaded = world_ab();
    let prepared_b = loaded.prepare(adt_b(), file_b().to_vec()).unwrap();
    loaded.commit(prepared_b).unwrap();
    assert_eq!(loaded.resident_adts(), [adt_b()]);
    let prepared_a = loaded.prepare(adt_a(), file_a().to_vec()).unwrap();
    loaded.commit(prepared_a).unwrap();
    assert_eq!(loaded.resident_adts(), [adt_a(), adt_b()]);
    assert!(loaded.is_resident(adt_a()));
    loaded.unload(adt_a()).unwrap();
    assert!(!loaded.is_resident(adt_a()));
    assert_eq!(loaded.resident_adts(), [adt_b()]);
}

/// A box with the given corners.
fn bounds(min_x: f64, min_y: f64, max_x: f64, max_y: f64) -> BakeBox {
    BakeBox {
        min_x,
        min_y,
        max_x,
        max_y,
    }
}

#[test]
fn adts_in_box_lists_the_known_adts_that_meet_the_box() {
    let far = AdtKey { ax: 10, ay: 50 };
    let world = world_listing(&[adt_b(), far, adt_a()]);
    let inside = bounds(-10.0, -10.0, -5.0, -5.0);
    assert_eq!(world.adts_in_box(&inside), [adt_a()]);

    let across = bounds(-10.0, -TILE_YD - 5.0, -5.0, -TILE_YD + 5.0);
    assert_eq!(world.adts_in_box(&across), [adt_a(), adt_b()]);

    let everything = bounds(-1e9, -1e9, 1e9, 1e9);
    assert_eq!(world.adts_in_box(&everything), [far, adt_a(), adt_b()]);
}

#[test]
fn adts_in_box_counts_a_box_that_only_touches_an_edge() {
    let world = world_listing(&[adt_a()]);
    let area = adt_a().bounds();
    let touching = bounds(area.max_x, area.min_y, area.max_x + 10.0, area.max_y);
    assert_eq!(world.adts_in_box(&touching), [adt_a()]);

    let corner = bounds(area.max_x, area.max_y, area.max_x + 1.0, area.max_y + 1.0);
    assert_eq!(world.adts_in_box(&corner), [adt_a()]);

    let apart = bounds(
        area.max_x + 0.001,
        area.min_y,
        area.max_x + 10.0,
        area.max_y,
    );
    assert!(world.adts_in_box(&apart).is_empty());
}

#[test]
fn adts_in_box_returns_nothing_for_an_empty_box() {
    let world = world_listing(&[adt_a()]);
    let inverted_x = bounds(-5.0, -10.0, -10.0, -5.0);
    assert!(world.adts_in_box(&inverted_x).is_empty());
    let inverted_y = bounds(-10.0, -5.0, -5.0, -10.0);
    assert!(world.adts_in_box(&inverted_y).is_empty());
    let not_a_number = bounds(f64::NAN, -10.0, -5.0, -5.0);
    assert!(world.adts_in_box(&not_a_number).is_empty());
    let point = bounds(-7.0, -7.0, -7.0, -7.0);
    assert_eq!(world.adts_in_box(&point), [adt_a()]);
}

/// The indoor-capable settings of the indoor tests.
fn settings_indoor() -> NavSettings {
    NavSettings {
        indoor_bits: true,
        ..settings_a()
    }
}

#[test]
fn a_file_with_an_indoor_section_prepares_and_commits() {
    let indoor = HalfIndoor::new(-50.0);
    let file = testkit::wnav_file(MAP, adt_a(), &[(0, 0)], &settings_indoor(), Some(&indoor));
    let spec = testkit::world_spec(&settings_indoor(), MAP, &[(adt_a(), &file)]);
    let mut world = NavWorld::new(spec).unwrap();
    let prepared = world.prepare(adt_a(), file.clone()).unwrap();
    let prepared_bytes = prepared.resident_bytes();
    world.commit(prepared).unwrap();
    assert!(world.is_resident(adt_a()));
    assert_eq!(world.resident_bytes(), prepared_bytes);

    let parsed = parse_wnav(&file).unwrap();
    let indoor_bytes: usize = parsed
        .records
        .iter()
        .map(|record| record.indoor.map_or(0, <[u8]>::len))
        .sum();
    assert!(indoor_bytes > 0);

    // The same floor baked without indoor bits holds the tiles alone.
    let plain_file = testkit::wnav_file(MAP, adt_a(), &[(0, 0)], &settings_a(), None);
    let plain_world = NavWorld::new(testkit::world_spec(
        &settings_a(),
        MAP,
        &[(adt_a(), &plain_file)],
    ))
    .unwrap();
    let plain = plain_world.prepare(adt_a(), plain_file).unwrap();
    assert_eq!(prepared_bytes, plain.resident_bytes() + indoor_bytes);

    for record in &parsed.records {
        let sub = SubtileKey {
            adt: adt_a(),
            sc: record.sc,
            sr: record.sr,
        };
        assert_eq!(world.indoor_bits(sub), record.indoor);
        assert!(record.indoor.is_some());
    }
}

#[test]
fn a_world_without_indoor_bits_holds_none() {
    let mut world = world_a();
    let prepared = world.prepare(adt_a(), file_a().to_vec()).unwrap();
    world.commit(prepared).unwrap();
    let sub = SubtileKey {
        adt: adt_a(),
        sc: 0,
        sr: 0,
    };
    assert!(world.indoor_bits(sub).is_none());
}

#[test]
fn a_commit_the_library_refuses_leaves_no_tile_behind() {
    let mut bake = testkit::floor_bake(MAP, adt_a(), &[(0, 0), (1, 0)], &settings_a(), None);
    let later = bake
        .subtiles
        .iter_mut()
        .find(|blob| (blob.sc, blob.sr) == (1, 0))
        .unwrap();
    // Layer 1 does not exist in a world with one layer per column.
    later.dnav[16..20].copy_from_slice(&1i32.to_le_bytes());
    let file = encode_wnav(&bake, &settings_a(), [0; 16]).unwrap();
    let spec = testkit::spec_serving(&settings_a(), MAP, adt_a(), &file, &file);
    let mut world = NavWorld::new(spec).unwrap();

    let prepared = world.prepare(adt_a(), file.clone()).unwrap();
    let refused = world.commit(prepared).unwrap_err();
    assert!(
        matches!(refused, NavError::Library { op: "commit", .. }),
        "{refused:?}"
    );
    assert!(!world.is_resident(adt_a()));
    assert_eq!(world.resident_bytes(), 0);
    let first = SubtileKey {
        adt: adt_a(),
        sc: 0,
        sr: 0,
    };
    let (x, y) = first.detour_tile(4).unwrap();
    assert!(world.navmesh().tile_index_at(x, y, 0).is_none());
}

#[test]
fn a_world_reports_its_spec() {
    let world = world_a();
    assert_eq!(world.map_id(), MAP);
    assert_eq!(world.generation(), Generation(0x0123_4567_89ab_cdef));
    assert_eq!(*world.settings(), settings_a());
    assert_eq!(world.known_adts(), [adt_a()]);
    assert!(world.island_bytes() > 0);
}

/// The spec of the first ADT.
fn spec_a() -> WorldSpec {
    testkit::world_spec(&settings_a(), MAP, &[(adt_a(), file_a())])
}

#[test]
fn a_spec_with_a_duplicate_adt_is_refused() {
    let mut spec = spec_a();
    let again = spec.baked[0].clone();
    spec.baked.push(again);
    let refused = NavWorld::new(spec).unwrap_err();
    assert!(matches!(
        refused,
        NavError::InvalidArgument("duplicate ADT")
    ));
}

#[test]
fn a_spec_with_a_sub_tile_outside_k_is_refused() {
    let mut spec = spec_a();
    spec.baked[0].subtiles.push((4, 0));
    let refused = NavWorld::new(spec).unwrap_err();
    assert!(matches!(
        refused,
        NavError::InvalidArgument("sub-tile index not below k")
    ));
    let mut by_row = spec_a();
    by_row.baked[0].subtiles.push((0, 4));
    assert!(NavWorld::new(by_row).is_err());
}

#[test]
fn a_spec_with_a_repeated_sub_tile_is_refused() {
    let mut spec = spec_a();
    let first = spec.baked[0].subtiles[0];
    spec.baked[0].subtiles.push(first);
    let refused = NavWorld::new(spec).unwrap_err();
    assert!(matches!(
        refused,
        NavError::InvalidArgument("duplicate sub-tile")
    ));
}

#[test]
fn a_spec_with_invalid_settings_is_refused() {
    let mut spec = spec_a();
    spec.settings.agent_radius_cells = 300;
    let refused = NavWorld::new(spec).unwrap_err();
    let NavError::InvalidSettings(rules) = refused else {
        panic!("expected invalid settings");
    };
    assert!(rules.contains(&SettingsRule::Border));
}

#[test]
fn a_spec_without_an_islands_record_is_refused() {
    let mut spec = spec_a();
    spec.islands = IslandTable::from_runs(1, Vec::new()).unwrap();
    let refused = NavWorld::new(spec).unwrap_err();
    assert!(matches!(refused, NavError::BadLayout("islands")));
}

#[test]
fn a_spec_with_islands_of_another_file_is_refused() {
    let mut spec = spec_a();
    spec.baked[0].sha256[0] ^= 1;
    let refused = NavWorld::new(spec).unwrap_err();
    assert!(matches!(refused, NavError::BadLayout("islands")));
}

#[test]
fn a_spec_with_an_invalid_height_range_is_refused() {
    for (z_min, z_max) in [(10.0, 5.0), (f32::NAN, 5.0), (0.0, f32::INFINITY)] {
        let mut spec = spec_a();
        spec.z_min = z_min;
        spec.z_max = z_max;
        let refused = NavWorld::new(spec).unwrap_err();
        assert!(
            matches!(refused, NavError::InvalidArgument(_)),
            "{z_min} {z_max}"
        );
    }
}

#[test]
fn a_spec_with_an_equal_height_range_is_accepted() {
    let mut spec = spec_a();
    spec.z_min = 3.0;
    spec.z_max = 3.0;
    assert!(NavWorld::new(spec).is_ok());
}

/// A deterministic generator of test input (xorshift64), so a failure repeats.
struct Rng(u64);

impl Rng {
    /// The next value.
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    /// A value below `limit`.
    fn below(&mut self, limit: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(limit).unwrap()).unwrap()
    }
}

#[test]
fn every_truncation_of_a_file_is_refused_without_panicking() {
    let valid = file_a();
    for cut in (0..valid.len()).step_by(3) {
        let truncated = valid[..cut].to_vec();
        let world = world_serving(&settings_a(), MAP, &truncated);
        assert!(world.prepare(adt_a(), truncated).is_err(), "cut at {cut}");
    }
}

#[test]
fn preparing_mutated_files_never_panics() {
    let valid = file_a();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut outcomes = (0usize, 0usize);
    for round in 0..300 {
        let mut mutated = valid.to_vec();
        if round % 5 == 0 {
            let cut = rng.below(mutated.len());
            mutated.truncate(cut);
        } else {
            for _ in 0..=rng.below(3) {
                let at = rng.below(mutated.len().min(400));
                mutated[at] = u8::try_from(rng.next() & 0xff).unwrap();
            }
        }
        // The world records the hash of the mutated bytes, so the parser itself is exercised.
        let world = world_serving(&settings_a(), MAP, &mutated);
        match world.prepare(adt_a(), mutated) {
            Ok(_) => outcomes.0 += 1,
            Err(_) => outcomes.1 += 1,
        }
    }
    assert!(outcomes.1 > 0, "no mutation was refused: {outcomes:?}");
}
