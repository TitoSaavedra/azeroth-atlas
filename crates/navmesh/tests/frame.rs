//! Keys and frame behavior through the public API.
#![allow(
    clippy::float_cmp,
    reason = "exact corner values are part of the contract"
)]

use navmesh::{AdtKey, HALF_MAP_YD, NavError, SubtileKey, TILE_YD, south_east};

fn key(ax: u8, ay: u8, sc: u8, sr: u8) -> SubtileKey {
    SubtileKey {
        adt: AdtKey::new(ax, ay).unwrap(),
        sc,
        sr,
    }
}

#[test]
fn detour_tile_round_trips_at_corners_and_quadrants() {
    for k in [4u8, 8u8] {
        let last = k - 1;
        let mid = k / 2;
        let samples = [
            key(0, 0, 0, 0),
            key(63, 0, last, 0),
            key(0, 63, 0, last),
            key(63, 63, last, last),
            key(10, 12, mid, mid),
            key(50, 12, 1, mid),
            key(10, 52, mid, 1),
            key(50, 52, last, 0),
        ];
        for s in samples {
            let (tx, tz) = s.detour_tile(k).unwrap();
            assert!((0..64 * i32::from(k)).contains(&tx));
            assert!((0..64 * i32::from(k)).contains(&tz));
            assert_eq!(SubtileKey::from_detour_tile(tx, tz, k).unwrap(), s);
        }
    }
}

#[test]
fn detour_tile_matches_the_formula() {
    assert_eq!(key(63, 63, 3, 3).detour_tile(4).unwrap(), (0, 0));
    assert_eq!(
        key(0, 0, 0, 0).detour_tile(4).unwrap(),
        (63 * 4 + 3, 63 * 4 + 3)
    );
    // Asymmetric key: tx = (63 - 10) * 4 + (3 - 1), tz = (63 - 12) * 4 + (3 - 2).
    assert_eq!(key(10, 12, 1, 2).detour_tile(4).unwrap(), (214, 205));
    // k = 8: tx = (63 - 5) * 8 + (7 - 6), tz = (63 - 9) * 8 + (7 - 2).
    assert_eq!(key(5, 9, 6, 2).detour_tile(8).unwrap(), (465, 437));
}

#[test]
fn detour_tile_rejects_bad_k_and_indices() {
    assert!(matches!(
        key(0, 0, 0, 0).detour_tile(5),
        Err(NavError::InvalidArgument(_))
    ));
    assert!(matches!(
        key(0, 0, 4, 0).detour_tile(4),
        Err(NavError::InvalidArgument(_))
    ));
    assert!(matches!(
        key(0, 0, 0, 4).bounds(4),
        Err(NavError::InvalidArgument(_))
    ));
    assert!(SubtileKey::from_detour_tile(0, 0, 5).is_err());
}

#[test]
fn from_detour_tile_rejects_outside_the_grid() {
    assert!(SubtileKey::from_detour_tile(-1, 0, 4).is_err());
    assert!(SubtileKey::from_detour_tile(0, -1, 4).is_err());
    assert!(SubtileKey::from_detour_tile(256, 0, 4).is_err());
    assert!(SubtileKey::from_detour_tile(0, 256, 4).is_err());
    assert!(SubtileKey::from_detour_tile(255, 255, 4).is_ok());
    assert!(SubtileKey::from_detour_tile(511, 511, 8).is_ok());
    assert!(SubtileKey::from_detour_tile(512, 0, 8).is_err());
}

#[test]
fn adt_key_new_accepts_the_grid_only() {
    assert!(AdtKey::new(63, 63).is_ok());
    assert!(AdtKey::new(0, 0).is_ok());
    assert!(AdtKey::new(64, 0).is_err());
    assert!(AdtKey::new(0, 64).is_err());
}

#[test]
fn corner_and_south_east_of_the_centre_adt_are_the_origin() {
    let centre = AdtKey::new(32, 32).unwrap();
    assert_eq!(centre.corner(), (0.0, 0.0));
    assert_eq!(south_east(centre, 0.0, 0.0), (0.0, 0.0));
    let (south, east) = south_east(centre, -10.0, -20.0);
    assert_eq!((south, east), (10.0, 20.0));
    let nw = AdtKey::new(0, 0).unwrap();
    assert_eq!(nw.corner(), (HALF_MAP_YD, HALF_MAP_YD));
    // x runs with ay and y runs with ax.
    let off_centre = AdtKey::new(10, 20).unwrap();
    assert_eq!(
        off_centre.corner(),
        (HALF_MAP_YD - 20.0 * TILE_YD, HALF_MAP_YD - 10.0 * TILE_YD)
    );
    let (cx, cy) = off_centre.corner();
    let (south, east) = south_east(off_centre, cx - 3.0, cy - 5.0);
    assert!((south - 3.0).abs() < 1e-9);
    assert!((east - 5.0).abs() < 1e-9);
}

#[test]
fn bounds_span_one_tile() {
    let b = AdtKey::new(5, 9).unwrap().bounds();
    assert!((b.max_x - b.min_x - TILE_YD).abs() < 1e-9);
    assert!((b.max_y - b.min_y - TILE_YD).abs() < 1e-9);
    let (cx, cy) = AdtKey::new(5, 9).unwrap().corner();
    assert_eq!((b.max_x, b.max_y), (cx, cy));
}

#[test]
fn subtile_bounds_tile_the_adt_without_gaps() {
    for k in [4u8, 8u8] {
        let adt = AdtKey::new(7, 20).unwrap();
        let outer = adt.bounds();
        let first = SubtileKey { adt, sc: 0, sr: 0 }.bounds(k).unwrap();
        let last = SubtileKey {
            adt,
            sc: k - 1,
            sr: k - 1,
        }
        .bounds(k)
        .unwrap();
        assert_eq!((first.max_x, first.max_y), (outer.max_x, outer.max_y));
        assert!((last.min_x - outer.min_x).abs() < 1e-9);
        assert!((last.min_y - outer.min_y).abs() < 1e-9);
        assert!((first.max_x - first.min_x - TILE_YD / f64::from(k)).abs() < 1e-9);
    }
}

#[test]
fn subtile_bounds_place_row_along_x_and_column_along_y() {
    let adt = AdtKey::new(7, 20).unwrap();
    let outer = adt.bounds();
    let width = TILE_YD / 4.0;
    let b = SubtileKey { adt, sc: 1, sr: 2 }.bounds(4).unwrap();
    assert!((b.max_x - (outer.max_x - 2.0 * width)).abs() < 1e-9);
    assert!((b.max_y - (outer.max_y - width)).abs() < 1e-9);
    assert!((b.min_x - (b.max_x - width)).abs() < 1e-9);
    assert!((b.min_y - (b.max_y - width)).abs() < 1e-9);
}

#[test]
fn containing_puts_shared_edges_in_the_south_east_adt() {
    let a = AdtKey::new(10, 20).unwrap();
    let (cx, cy) = a.corner();
    // The corner is shared with ADTs to the north and west; the point belongs to this one.
    assert_eq!(AdtKey::containing(cx, cy).unwrap(), a);
    // The south edge (x = min_x) belongs to the ADT to the south.
    let b = a.bounds();
    assert_eq!(
        AdtKey::containing(b.min_x, cy - 1.0).unwrap(),
        AdtKey::new(10, 21).unwrap()
    );
    // The east edge (y = min_y) belongs to the ADT to the east.
    assert_eq!(
        AdtKey::containing(cx - 1.0, b.min_y).unwrap(),
        AdtKey::new(11, 20).unwrap()
    );
    // An inner point stays in place.
    assert_eq!(AdtKey::containing(cx - 1.0, cy - 1.0).unwrap(), a);
}

#[test]
fn containing_matches_every_corner() {
    for ax in 0..64u8 {
        for ay in [0u8, 17, 63] {
            let a = AdtKey::new(ax, ay).unwrap();
            let (cx, cy) = a.corner();
            assert_eq!(AdtKey::containing(cx, cy).unwrap(), a);
        }
    }
}

#[test]
fn containing_rejects_outside_and_non_finite_points() {
    assert!(AdtKey::containing(HALF_MAP_YD + 1.0, 0.0).is_err());
    assert!(AdtKey::containing(0.0, HALF_MAP_YD + 1.0).is_err());
    assert!(AdtKey::containing(-HALF_MAP_YD, 0.0).is_err());
    assert!(AdtKey::containing(0.0, -HALF_MAP_YD - 1.0).is_err());
    assert!(AdtKey::containing(f64::NAN, 0.0).is_err());
    assert!(AdtKey::containing(0.0, f64::INFINITY).is_err());
    assert!(AdtKey::containing(HALF_MAP_YD, HALF_MAP_YD).is_ok());
}
