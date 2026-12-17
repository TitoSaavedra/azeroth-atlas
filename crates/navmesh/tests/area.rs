//! Area table behavior through the public API.

use navmesh::area::AREAS;
use navmesh::{AreaSet, DefaultCost, MERGED_AREAS, NavError, PAINT_ORDER, SurfaceArea};

#[test]
fn from_id_accepts_one_to_eight_only() {
    for id in 1..=8u8 {
        assert_eq!(SurfaceArea::from_id(id).unwrap() as u8, id);
    }
    for id in [0u8, 9, 63, 255] {
        assert!(matches!(SurfaceArea::from_id(id), Err(NavError::UnknownArea(got)) if got == id));
    }
}

#[test]
fn flags_equal_the_table() {
    let expected = [
        0x0003u16, 0x0005, 0x0009, 0x0011, 0x0021, 0x0041, 0x0081, 0x0101,
    ];
    for (row, flag) in AREAS.iter().zip(expected) {
        assert_eq!(row.flag, flag);
        assert_eq!(row.area.flag(), flag);
    }
}

#[test]
fn table_rows_follow_the_design() {
    for (index, row) in AREAS.iter().enumerate() {
        assert_eq!(row.area as usize, index + 1);
        assert_eq!(format!("{:?}", row.area), row.name);
    }
    assert_eq!(AREAS[3].default_cost, DefaultCost::NotApplicable);
    assert_eq!(AREAS[6].default_cost, DefaultCost::SteepFactor);
    assert_eq!(AREAS[2].default_cost, DefaultCost::Fixed(1.0));
    assert_eq!(AREAS[0].default_cost, DefaultCost::GroundOverSwim);
    let excluded: Vec<u8> = AREAS
        .iter()
        .filter(|r| r.default_excluded)
        .map(|r| r.area as u8)
        .collect();
    assert_eq!(excluded, [1, 4, 5]);
    assert_eq!(AREAS[7].producer, "solid-slope-0-46");
}

#[test]
fn orders_list_the_designed_areas() {
    assert_eq!(
        PAINT_ORDER,
        [
            SurfaceArea::ShallowWater,
            SurfaceArea::DeepWater,
            SurfaceArea::Impassable,
            SurfaceArea::Fatigue,
            SurfaceArea::Hazard,
        ]
    );
    assert_eq!(
        MERGED_AREAS,
        [
            SurfaceArea::Fatigue,
            SurfaceArea::DeepWater,
            SurfaceArea::ShallowWater,
            SurfaceArea::Steep,
            SurfaceArea::Ground,
        ]
    );
}

#[test]
fn every_row_matches_the_design_literal() {
    use DefaultCost::{Fixed, GroundOverSwim, NotApplicable, SteepFactor};
    let expected = [
        (
            SurfaceArea::Fatigue,
            "Fatigue",
            0x0003u16,
            GroundOverSwim,
            true,
            "liquid-surface-fatigue;paint-fatigue",
        ),
        (
            SurfaceArea::DeepWater,
            "DeepWater",
            0x0005,
            GroundOverSwim,
            false,
            "liquid-surface-deep;paint-deep-floor",
        ),
        (
            SurfaceArea::ShallowWater,
            "ShallowWater",
            0x0009,
            Fixed(1.0),
            false,
            "liquid-surface-shallow;paint-shallow-floor",
        ),
        (
            SurfaceArea::Hazard,
            "Hazard",
            0x0011,
            NotApplicable,
            true,
            "paint-hazard",
        ),
        (
            SurfaceArea::Impassable,
            "Impassable",
            0x0021,
            Fixed(1.0),
            true,
            "paint-impassable",
        ),
        (
            SurfaceArea::Elevator,
            "Elevator",
            0x0041,
            Fixed(1.0),
            false,
            "offmesh-elevator",
        ),
        (
            SurfaceArea::Steep,
            "Steep",
            0x0081,
            SteepFactor,
            false,
            "solid-slope-46-50",
        ),
        (
            SurfaceArea::Ground,
            "Ground",
            0x0101,
            Fixed(1.0),
            false,
            "solid-slope-0-46",
        ),
    ];
    for (row, (area, name, flag, cost, excluded, producer)) in AREAS.iter().zip(expected) {
        assert_eq!(row.area, area);
        assert_eq!(row.name, name);
        assert_eq!(row.flag, flag);
        assert_eq!(row.default_cost, cost);
        assert_eq!(row.default_excluded, excluded);
        assert_eq!(row.producer, producer);
    }
}

#[test]
fn area_set_adds_and_finds_members() {
    let empty = AreaSet::default();
    assert!(!empty.contains(SurfaceArea::Ground));
    let set = empty.with(SurfaceArea::Ground).with(SurfaceArea::Steep);
    assert!(set.contains(SurfaceArea::Ground));
    assert!(set.contains(SurfaceArea::Steep));
    assert!(!set.contains(SurfaceArea::Hazard));
    assert_eq!(set.with(SurfaceArea::Ground), set);
}
