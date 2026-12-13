//! R12: the assembled route data, through the public API.

use routedata::data::{AreaAt, RouteData, RouteDataError};
use routedata::grid::{AreaGrid, NO_ADT};
use routedata::index::{AreaFileRef, FileRef, RouteIndex};
use routedata::snapshot::Snapshot;

const FIXTURE: &[u8] = include_bytes!("fixtures/snapshot.example.json");

fn snapshot() -> Snapshot {
    Snapshot::parse(FIXTURE).expect("the fixture parses")
}

/// A grid of map 9001 whose first chunk holds area 99001 and whose second holds no ADT.
fn grid_9001() -> AreaGrid {
    let mut grid = AreaGrid::new(9001, 31, 31, 1, 1).expect("box");
    let mut ids = [NO_ADT; 256];
    ids[0] = 99001;
    ids[2] = 99002;
    grid.set_adt(31, 31, &ids).expect("inside");
    grid
}

fn grid_9002() -> AreaGrid {
    AreaGrid::new(9002, 0, 0, 1, 1).expect("box")
}

fn area_ref(map_id: u32, cells: u32) -> AreaFileRef {
    AreaFileRef {
        map_id,
        file: format!("areas/{map_id}-0000000000000000.warg"),
        bytes: 0,
        sha256: "0".repeat(64),
        cells,
    }
}

fn index() -> RouteIndex {
    RouteIndex {
        generation: "0123456789abcdef".to_owned(),
        build: "0.0.0.00000".to_owned(),
        curated_version: 1,
        curated_revision: 1,
        snapshot: FileRef {
            file: "snapshot-0000000000000000.json".to_owned(),
            bytes: 0,
            sha256: "0".repeat(64),
        },
        areas: vec![area_ref(9001, 256), area_ref(9002, 256)],
    }
}

fn assembled() -> RouteData {
    RouteData::assemble(index(), snapshot(), vec![grid_9002(), grid_9001()]).expect("assembles")
}

#[test]
fn assemble_reports_every_mismatch_at_once() {
    let mut bad_index = index();
    bad_index.build = "1.2.3.45678".to_owned();
    bad_index.curated_revision = 9;
    bad_index.curated_version = 3;
    let errors =
        RouteData::assemble(bad_index, snapshot(), vec![grid_9001()]).expect_err("rejected");
    assert_eq!(
        errors.errors,
        vec![
            RouteDataError::BuildMismatch {
                index: "1.2.3.45678".to_owned(),
                snapshot: "0.0.0.00000".to_owned()
            },
            RouteDataError::CuratedVersionMismatch {
                index: 3,
                snapshot: 1
            },
            RouteDataError::CuratedRevisionMismatch {
                index: 9,
                snapshot: 1
            },
            RouteDataError::MissingGrid { map_id: 9002 },
        ]
    );
    assert_eq!(errors.to_string(), "4 route data problem(s)");
}

#[test]
fn assemble_rejects_extra_duplicate_and_miscounted_grids() {
    let mut miscounted = index();
    miscounted.areas[0].cells = 5;
    let extra = AreaGrid::new(9003, 0, 0, 1, 1).expect("box");
    let errors = RouteData::assemble(
        miscounted,
        snapshot(),
        vec![grid_9001(), grid_9001(), grid_9002(), extra],
    )
    .expect_err("rejected");
    assert_eq!(
        errors.errors,
        vec![
            RouteDataError::DuplicateGrid { map_id: 9001 },
            RouteDataError::CellCountMismatch {
                map_id: 9001,
                index: 5,
                grid: 256
            },
            RouteDataError::ExtraGrid { map_id: 9003 },
        ]
    );
}

#[test]
fn lookups_return_the_fixture_records() {
    let data = assembled();
    assert_eq!(data.generation(), "0123456789abcdef");
    assert_eq!(data.snapshot(), &snapshot());
    assert_eq!(data.area(99001).expect("area").name, "Example Vale");
    assert_eq!(data.area(99005).expect("area").name, "Example Sanctuary");
    assert_eq!(data.area(5), None);
    assert_eq!(data.taxi_node(2).expect("node").name, "Example Ridge");
    assert_eq!(data.taxi_node(3), None);
    assert_eq!(data.elevator(1).expect("elevator").key, "example-lift");
    assert_eq!(data.elevator(2), None);
    assert_eq!(data.grid(9001).expect("grid").map_id(), 9001);
    assert_eq!(data.grid(1), None);
}

#[test]
fn area_at_tells_no_grid_no_adt_and_area() {
    let data = assembled();
    let grid = data.grid(9001).expect("grid");
    let center = |col: u32, row: u32| {
        let [x_min, y_min, x_max, y_max] = grid.cell_box(col, row);
        (f64::midpoint(x_min, x_max), f64::midpoint(y_min, y_max))
    };
    let (x, y) = center(0, 0);
    assert_eq!(data.area_at(9001, x, y), AreaAt::Area(99001));
    let (x, y) = center(2, 0);
    assert_eq!(data.area_at(9001, x, y), AreaAt::Area(99002));
    let (x, y) = center(1, 0);
    assert_eq!(data.area_at(9001, x, y), AreaAt::NoAdt);
    assert_eq!(data.area_at(9001, 1.0e7, 0.0), AreaAt::NoGrid);
    assert_eq!(data.area_at(4242, x, y), AreaAt::NoGrid);
    assert_eq!(data.area_at(9001, f64::NAN, 0.0), AreaAt::NoGrid);
}
