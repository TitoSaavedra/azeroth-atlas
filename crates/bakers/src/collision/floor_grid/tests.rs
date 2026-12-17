//! Tests of the floor face search: the plane height rule and the bin grid against its brute-force twin.

#![allow(
    clippy::float_cmp,
    reason = "heights are compared bit for bit against the same arithmetic"
)]

use wowread::world_frame::UNIT_YD;

use super::{FloorFace, FloorGrid, brute_find_floor, brute_highest_below, plane_height};
use crate::collision::FloorSource;
use crate::collision::test_support::Xorshift64;

/// Number of seeded random cases of the grid-against-brute-force check.
const RANDOM_CASES: u64 = 2_000;

/// Builds a face of group `group` from three `[x, y, z]` corners.
fn face(group: u16, a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> FloorFace {
    FloorFace {
        group,
        corners: [a, b, c],
    }
}

/// Builds a flat square of two faces at height `z`, from `(0, 0)` to `(side, side)`.
fn square(group: u16, side: f64, z: f64) -> Vec<FloorFace> {
    vec![
        face(group, [0.0, 0.0, z], [side, 0.0, z], [side, side, z]),
        face(group, [0.0, 0.0, z], [side, side, z], [0.0, side, z]),
    ]
}

#[test]
fn plane_height_follows_a_sloped_face() {
    let sloped = [[0.0, 0.0, 1.0], [10.0, 0.0, 2.0], [0.0, 10.0, 3.0]];
    assert_eq!(plane_height(&sloped, 0.0, 0.0), Some(1.0));
    assert_eq!(plane_height(&sloped, 5.0, 0.0), Some(1.5));
    assert_eq!(plane_height(&sloped, 0.0, 5.0), Some(2.0));
    assert_eq!(plane_height(&sloped, 2.0, 2.0), Some(1.0 + 0.2 + 0.4));
}

#[test]
fn plane_height_includes_the_edges_and_a_hair_beyond() {
    let flat = [[0.0, 0.0, 4.0], [10.0, 0.0, 4.0], [0.0, 10.0, 4.0]];
    assert_eq!(plane_height(&flat, 5.0, 5.0), Some(4.0));
    assert_eq!(plane_height(&flat, 5.0, 0.0), Some(4.0));
    assert_eq!(plane_height(&flat, 5.0, -0.00005), Some(4.0));
    assert_eq!(plane_height(&flat, 5.0, -0.001), None);
    assert_eq!(plane_height(&flat, 6.0, 6.0), None);
}

#[test]
fn plane_height_ignores_vertical_and_degenerate_faces() {
    let wall = [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [0.0, 0.0, 10.0]];
    assert_eq!(plane_height(&wall, 5.0, 0.0), None);
    let nearly_vertical = [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0], [0.0, 0.05, 10.0]];
    assert_eq!(plane_height(&nearly_vertical, 5.0, 0.02), None);
    let line = [[0.0, 0.0, 1.0], [5.0, 5.0, 2.0], [10.0, 10.0, 3.0]];
    assert_eq!(plane_height(&line, 5.0, 5.0), None);
    let not_finite = [[0.0, 0.0, f64::NAN], [10.0, 0.0, 0.0], [0.0, 10.0, 0.0]];
    assert_eq!(plane_height(&not_finite, 1.0, 1.0), None);
}

#[test]
fn a_face_at_the_surface_tolerance_counts_and_just_above_does_not() {
    let grid = FloorGrid::build(square(0, 10.0, 6.05));
    assert_eq!(grid.highest_below(5.0, 3.0, 6.0, None), Some(6.05));
    let grid = FloorGrid::build(square(0, 10.0, 6.06));
    assert_eq!(grid.highest_below(5.0, 3.0, 6.0, None), None);
}

#[test]
fn the_highest_counted_face_wins_and_a_face_above_is_never_the_floor() {
    let mut faces = square(0, 10.0, 1.0);
    faces.extend(square(0, 10.0, 3.0));
    faces.extend(square(0, 10.0, 8.0));
    let grid = FloorGrid::build(faces);
    assert_eq!(grid.highest_below(5.0, 3.0, 6.0, None), Some(3.0));
}

#[test]
fn a_point_outside_the_grid_or_over_an_empty_grid_finds_nothing() {
    let grid = FloorGrid::build(square(0, 10.0, 1.0));
    assert_eq!(grid.highest_below(-50.0, 5.0, 6.0, None), None);
    assert_eq!(grid.highest_below(5.0, 500.0, 6.0, None), None);
    let empty = FloorGrid::build(Vec::new());
    assert_eq!(empty.highest_below(0.0, 0.0, 6.0, None), None);
    let only_walls = FloorGrid::build(vec![face(
        0,
        [0.0, 0.0, 0.0],
        [10.0, 0.0, 0.0],
        [0.0, 0.0, 10.0],
    )]);
    assert_eq!(only_walls.highest_below(5.0, 0.0, 6.0, None), None);
}

#[test]
fn find_floor_prefers_the_own_group_then_the_placement() {
    let mut faces = square(1, 10.0, 1.0);
    faces.extend(square(2, 10.0, 4.0));
    let grid = FloorGrid::build(faces);
    assert_eq!(
        grid.find_floor(5.0, 3.0, 6.0, 1),
        Some((1.0, FloorSource::GroupFaces))
    );
    assert_eq!(
        grid.find_floor(5.0, 3.0, 6.0, 3),
        Some((4.0, FloorSource::PlacementFaces))
    );
    assert_eq!(grid.find_floor(5.0, 3.0, 0.0, 3), None);
}

#[test]
fn a_footprint_larger_than_the_bin_cap_still_answers_like_the_brute_force() {
    let faces = vec![
        face(
            0,
            [0.0, 0.0, 2.0],
            [100_000.0, 0.0, 2.0],
            [0.0, 100_000.0, 2.0],
        ),
        face(0, [10.0, 10.0, 5.0], [14.0, 10.0, 5.0], [10.0, 14.0, 5.0]),
    ];
    let grid = FloorGrid::build(faces.clone());
    for (x, y) in [(11.0, 11.0), (50.0, 50.0), (99_000.0, 500.0), (0.0, 0.0)] {
        assert_eq!(
            grid.find_floor(x, y, 6.0, 0),
            brute_find_floor(&faces, x, y, 6.0, 0),
            "point ({x}, {y})"
        );
    }
}

/// Gives a random coordinate on a quarter-yard lattice, so corners often sit exactly on faces' edges and bin edges.
fn lattice(rng: &mut Xorshift64, span: u64) -> f64 {
    // The lattice index is below 2^16, so the conversion is exact.
    #[allow(clippy::cast_precision_loss, reason = "the index is below 2^16")]
    let value = rng.below(span * 4) as f64 * 0.25;
    value
}

/// Builds a random soup of faces: some vertical, some off the lattice, several groups.
fn random_soup(rng: &mut Xorshift64) -> Vec<FloorFace> {
    let count = 1 + rng.below(25);
    let mut faces = Vec::new();
    for _ in 0..count {
        let mut corners = [[0.0_f64; 3]; 3];
        for corner in &mut corners {
            let is_off_lattice = rng.below(4) == 0;
            let jitter = if is_off_lattice {
                rng.next_f64() * UNIT_YD
            } else {
                0.0
            };
            *corner = [
                lattice(rng, 40) + jitter,
                lattice(rng, 40) + jitter,
                lattice(rng, 12) - 3.0,
            ];
        }
        if rng.below(8) == 0 {
            corners[2][0] = corners[0][0];
            corners[2][1] = corners[0][1];
        }
        let group = u16::try_from(rng.below(3)).unwrap_or(0);
        faces.push(face(group, corners[0], corners[1], corners[2]));
    }
    faces
}

#[test]
fn the_grid_query_equals_the_brute_force_scan_on_random_soups() {
    for seed in 1..=RANDOM_CASES {
        let mut rng = Xorshift64::new(seed);
        let faces = random_soup(&mut rng);
        let grid = FloorGrid::build(faces.clone());
        for _ in 0..8 {
            let on_face_corner = rng.below(3) == 0;
            let (x, y) = if on_face_corner {
                let picked = &faces[usize::try_from(rng.below(faces.len() as u64)).unwrap_or(0)];
                let corner = picked.corners[usize::try_from(rng.below(3)).unwrap_or(0)];
                (corner[0], corner[1])
            } else {
                (lattice(&mut rng, 44) - 2.0, lattice(&mut rng, 44) - 2.0)
            };
            let surface = lattice(&mut rng, 12) - 3.0;
            let group = u16::try_from(rng.below(4)).unwrap_or(0);
            assert_eq!(
                grid.find_floor(x, y, surface, group),
                brute_find_floor(&faces, x, y, surface, group),
                "seed {seed}, point ({x}, {y}), surface {surface}, group {group}"
            );
            assert_eq!(
                grid.highest_below(x, y, surface, None),
                brute_highest_below(&faces, x, y, surface, None),
                "seed {seed}, point ({x}, {y}), surface {surface}"
            );
        }
    }
}
