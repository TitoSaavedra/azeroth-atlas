//! The audits of the verify pass over a [`NavWorld`]: whether the ends of a baked link are attached to ground, and
//! whether the polygons along the border of two adjacent sub-tiles are linked.

use crate::error::NavError;
use crate::frame::SubtileKey;
use crate::world::{BorderEdge, BorderTile, NavWorld};

/// Smallest horizontal overlap in yards of two border edges that Detour links.
const MIN_OVERLAP_YD: f32 = 0.1;

/// The result of [`border`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BorderReport {
    /// Pairs of a boundary edge of one sub-tile and one of the other that overlap horizontally by at least 0.1 yd and
    /// lie within twice the climb vertically (Detour's slab threshold).
    pub matched_edges: u32,
    /// Matched pairs in which at least one of the two edges has no external link to the polygon of the other.
    pub unlinked_edges: u32,
}

/// Whether each end of a baked link is attached to a ground polygon: the off-mesh polygon of the link holds a link
/// with `edge` 0 (the start) and one with `edge` 1 (the end).
///
/// # Arguments
/// `world` holds the tile with the link resident and `link_id` is the id of the link.
///
/// # Returns
/// `[start attached, end attached]`. An end whose tile is not resident reads as not attached.
///
/// # Errors
/// `NavError::UnknownLink` when no resident tile holds the link.
pub fn link_ends(world: &NavWorld, link_id: u32) -> Result<[bool; 2], NavError> {
    world.off_mesh_ends(link_id)
}

/// The side of tile `a` that faces tile `b` in Detour's numbering, `None` when they do not share a border.
fn side_towards(a: SubtileKey, b: SubtileKey, k: u8) -> Result<Option<u8>, NavError> {
    let (ax, az) = a.detour_tile(k)?;
    let (bx, bz) = b.detour_tile(k)?;
    let side = match (bx - ax, bz - az) {
        (1, 0) => Some(0),
        (0, 1) => Some(2),
        (-1, 0) => Some(4),
        (0, -1) => Some(6),
        _ => None,
    };
    Ok(side)
}

/// Detour's slab test of two edges: they overlap horizontally by at least [`MIN_OVERLAP_YD`] and, over the shared
/// span, their heights differ by at most twice `climb` at one end or cross.
fn overlaps(a: &BorderEdge, b: &BorderEdge, climb: f32) -> bool {
    let start = a.low[0].max(b.low[0]);
    let end = a.high[0].min(b.high[0]);
    if end - start < MIN_OVERLAP_YD {
        return false;
    }
    let height_at = |edge: &BorderEdge, position: f32| {
        let span = edge.high[0] - edge.low[0];
        if span <= 0.0 {
            edge.low[1]
        } else {
            edge.low[1] + (edge.high[1] - edge.low[1]) * (position - edge.low[0]) / span
        }
    };
    let at_start = height_at(b, start) - height_at(a, start);
    let at_end = height_at(b, end) - height_at(a, end);
    let crosses = at_start * at_end < 0.0;
    let limit = (climb * 2.0) * (climb * 2.0);
    crosses || at_start * at_start <= limit || at_end * at_end <= limit
}

/// Matches the edges of two border tiles. Pure over the edges, so its rules are testable without a world.
fn match_borders(a: &BorderTile, b: &BorderTile) -> BorderReport {
    let mut matched: u32 = 0;
    let mut unlinked: u32 = 0;
    for edge_a in &a.edges {
        for edge_b in &b.edges {
            if !overlaps(edge_a, edge_b, a.climb) {
                continue;
            }
            matched += 1;
            let a_reaches_b = edge_a.linked_to.contains(&(b.slot, edge_b.poly));
            let b_reaches_a = edge_b.linked_to.contains(&(a.slot, edge_a.poly));
            if !(a_reaches_b && b_reaches_a) {
                unlinked += 1;
            }
        }
    }
    BorderReport {
        matched_edges: matched,
        unlinked_edges: unlinked,
    }
}

/// Border audit of two adjacent resident sub-tiles: the polygon boundary edges on both sides that overlap
/// horizontally by at least 0.1 yd and lie within twice the climb vertically (Detour's slab test), and how many of those
/// pairs lack an external link in one direction or the other.
///
/// # Arguments
/// `world` holds both sub-tiles resident; `a` and `b` share a border (they differ by one in exactly one Detour tile
/// coordinate).
///
/// # Errors
/// `NavError::InvalidArgument` when the sub-tiles are not adjacent (equal, diagonal or farther apart) or outside the
/// grid; `NavError::NotResident` when one is not resident.
pub fn border(world: &NavWorld, a: SubtileKey, b: SubtileKey) -> Result<BorderReport, NavError> {
    let k = world.settings().subtiles_per_adt;
    let side =
        side_towards(a, b, k)?.ok_or(NavError::InvalidArgument("sub-tiles are not adjacent"))?;
    let tile_a = world.border_tile(a, side)?;
    let tile_b = world.border_tile(b, (side + 4) % 8)?;
    Ok(match_borders(&tile_a, &tile_b))
}

#[cfg(test)]
mod tests {
    use super::{border, link_ends, match_borders, overlaps};
    use crate::error::NavError;
    use crate::frame::{AdtKey, SubtileKey};
    use crate::testkit::{self, Scene, point};
    use crate::world::{BorderEdge, BorderTile, NavWorld};

    /// The map of the fixtures.
    const MAP: u32 = 3;

    /// A world of `scene` baked for `adts`, with the ADTs of `resident` loaded.
    fn world_of(scene: &Scene, adts: &[AdtKey], resident: &[AdtKey]) -> NavWorld {
        let settings = testkit::settings(1);
        let files = testkit::scene_files(MAP, scene, adts, &settings, None);
        let borrowed: Vec<(AdtKey, &[u8])> = files
            .iter()
            .map(|(adt, bytes)| (*adt, bytes.as_slice()))
            .collect();
        let spec = testkit::world_spec(&settings, MAP, &borrowed);
        let mut world = NavWorld::new(spec).unwrap();
        for (adt, bytes) in &files {
            if resident.contains(adt) {
                let prepared = world.prepare(*adt, bytes.clone()).unwrap();
                world.commit(prepared).unwrap();
            }
        }
        world
    }

    /// The middle of the core box of sub-tile `(sc, sr)` of the scene ADT.
    fn middle(sc: u8, sr: u8) -> (f32, f32) {
        let core = testkit::core_box(sc, sr);
        (
            testkit::narrow(f64::midpoint(core.min_x, core.max_x)),
            testkit::narrow(f64::midpoint(core.min_y, core.max_y)),
        )
    }

    /// A world of two small floors at heights 0 and 6 in sub-tiles `(0, 0)` and `(1, 0)`, joined by link 11 whose end
    /// `b` floats `float` yards above the upper floor.
    fn link_world(float: f32) -> NavWorld {
        let mut scene = Scene::new();
        let (ax, ay) = middle(0, 0);
        let (bx, by) = middle(1, 0);
        scene.floor(ax - 10.0, ay - 10.0, ax + 10.0, ay + 10.0, 0.0);
        scene.floor(bx - 10.0, by - 10.0, bx + 10.0, by + 10.0, 6.0);
        scene.link(11, point(ax, ay, 0.0), point(bx, by, 6.0 + float));
        world_of(&scene, &[testkit::adt()], &[testkit::adt()])
    }

    #[test]
    fn an_attached_link_has_both_ends_and_a_floating_end_misses_its_floor() {
        assert_eq!(link_ends(&link_world(0.0), 11).unwrap(), [true, true]);
        assert_eq!(link_ends(&link_world(2.0), 11).unwrap(), [true, false]);
    }

    #[test]
    fn an_end_whose_tile_is_not_resident_reads_as_not_attached() {
        let west = AdtKey { ax: 32, ay: 32 };
        let east = AdtKey { ax: 33, ay: 32 };
        let box_a = SubtileKey {
            adt: west,
            sc: 3,
            sr: 0,
        }
        .bounds(4)
        .unwrap();
        let box_b = SubtileKey {
            adt: east,
            sc: 0,
            sr: 0,
        }
        .bounds(4)
        .unwrap();
        let mid = |b: &crate::frame::BakeBox| {
            (
                testkit::narrow(f64::midpoint(b.min_x, b.max_x)),
                testkit::narrow(f64::midpoint(b.min_y, b.max_y)),
            )
        };
        let (ax, ay) = mid(&box_a);
        let (bx, by) = mid(&box_b);
        let mut scene = Scene::new();
        scene.floor(
            testkit::narrow(box_a.min_x.min(box_b.min_x)),
            testkit::narrow(box_a.min_y.min(box_b.min_y)),
            testkit::narrow(box_a.max_x.max(box_b.max_x)),
            testkit::narrow(box_a.max_y.max(box_b.max_y)),
            0.0,
        );
        scene.link(21, point(ax, ay, 0.0), point(bx, by, 0.0));
        let both = world_of(&scene, &[west, east], &[west, east]);
        assert_eq!(link_ends(&both, 21).unwrap(), [true, true]);
        let only_west = world_of(&scene, &[west, east], &[west]);
        assert_eq!(link_ends(&only_west, 21).unwrap(), [true, false]);
    }

    #[test]
    fn an_unknown_link_id_is_refused() {
        let world = link_world(0.0);
        assert!(matches!(
            link_ends(&world, 12),
            Err(NavError::UnknownLink(12))
        ));
        let unloaded = world_of(&Scene::new(), &[], &[]);
        assert!(matches!(
            link_ends(&unloaded, 11),
            Err(NavError::UnknownLink(11))
        ));
    }

    /// A key in the scene ADT.
    fn sub(sc: u8, sr: u8) -> SubtileKey {
        testkit::sub(sc, sr)
    }

    #[test]
    fn two_neighbour_sub_tiles_of_one_adt_match_and_are_linked() {
        let settings = testkit::settings(1);
        let scene = testkit::floor_scene(testkit::adt(), &[(0, 0), (1, 0), (0, 1)], &settings);
        let world = world_of(&scene, &[testkit::adt()], &[testkit::adt()]);
        for (a, b) in [(sub(0, 0), sub(1, 0)), (sub(0, 0), sub(0, 1))] {
            let report = border(&world, a, b).unwrap();
            assert!(report.matched_edges > 0, "{a:?} {b:?}");
            assert_eq!(report.unlinked_edges, 0, "{a:?} {b:?}");
            let back = border(&world, b, a).unwrap();
            assert_eq!(back, report);
        }
    }

    #[test]
    fn two_neighbour_sub_tiles_across_an_adt_edge_match_and_are_linked() {
        let settings = testkit::settings(1);
        let west = AdtKey { ax: 32, ay: 32 };
        let east = AdtKey { ax: 33, ay: 32 };
        let a = SubtileKey {
            adt: west,
            sc: 3,
            sr: 0,
        };
        let b = SubtileKey {
            adt: east,
            sc: 0,
            sr: 0,
        };
        let (ax, az) = a.detour_tile(4).unwrap();
        let (bx, bz) = b.detour_tile(4).unwrap();
        assert_eq!((bx - ax).abs() + (bz - az).abs(), 1);
        let (box_a, box_b) = (a.bounds(4).unwrap(), b.bounds(4).unwrap());
        let mut scene = Scene::new();
        scene.floor(
            testkit::narrow(box_a.min_x.min(box_b.min_x)),
            testkit::narrow(box_a.min_y.min(box_b.min_y)),
            testkit::narrow(box_a.max_x.max(box_b.max_x)),
            testkit::narrow(box_a.max_y.max(box_b.max_y)),
            0.0,
        );
        let _ = settings;
        let world = world_of(&scene, &[west, east], &[west, east]);
        let report = border(&world, a, b).unwrap();
        assert!(report.matched_edges > 0);
        assert_eq!(report.unlinked_edges, 0);
    }

    #[test]
    fn sub_tiles_that_are_not_adjacent_are_invalid_arguments() {
        let settings = testkit::settings(1);
        let scene =
            testkit::floor_scene(testkit::adt(), &[(0, 0), (1, 0), (2, 0), (1, 1)], &settings);
        let world = world_of(&scene, &[testkit::adt()], &[testkit::adt()]);
        for (a, b) in [
            (sub(0, 0), sub(2, 0)),
            (sub(0, 0), sub(0, 0)),
            (sub(0, 0), sub(1, 1)),
            (
                sub(0, 0),
                SubtileKey {
                    adt: AdtKey { ax: 40, ay: 40 },
                    sc: 0,
                    sr: 0,
                },
            ),
        ] {
            assert!(
                matches!(border(&world, a, b), Err(NavError::InvalidArgument(_))),
                "{a:?} {b:?}"
            );
        }
        let outside = SubtileKey {
            adt: testkit::adt(),
            sc: 4,
            sr: 0,
        };
        assert!(matches!(
            border(&world, sub(3, 0), outside),
            Err(NavError::InvalidArgument(_))
        ));
    }

    #[test]
    fn a_sub_tile_that_is_not_resident_is_refused() {
        let settings = testkit::settings(1);
        let scene = testkit::floor_scene(testkit::adt(), &[(0, 0), (1, 0)], &settings);
        let unloaded = world_of(&scene, &[testkit::adt()], &[]);
        assert!(matches!(
            border(&unloaded, sub(0, 0), sub(1, 0)),
            Err(NavError::NotResident(_))
        ));
        // Sub-tiles that hold no polygon are not in the world at all.
        let loaded = world_of(&scene, &[testkit::adt()], &[testkit::adt()]);
        assert!(matches!(
            border(&loaded, sub(2, 0), sub(3, 0)),
            Err(NavError::NotResident(_))
        ));
    }

    /// A border edge from `from` to `to` along the border at the heights `h0` and `h1`, linked to `linked`.
    fn edge(poly: u32, from: f32, to: f32, h0: f32, h1: f32, linked: &[(u32, u32)]) -> BorderEdge {
        BorderEdge {
            poly,
            edge: 0,
            low: [from, h0],
            high: [to, h1],
            linked_to: linked.to_vec(),
        }
    }

    #[test]
    fn edges_overlap_by_at_least_a_tenth_of_a_yard() {
        let a = edge(0, 0.0, 10.0, 0.0, 0.0, &[]);
        assert!(overlaps(&a, &edge(0, 5.0, 15.0, 0.0, 0.0, &[]), 0.8));
        assert!(overlaps(&a, &edge(0, 9.9, 20.0, 0.0, 0.0, &[]), 0.8));
        assert!(!overlaps(&a, &edge(0, 9.95, 20.0, 0.0, 0.0, &[]), 0.8));
        assert!(!overlaps(&a, &edge(0, 10.0, 20.0, 0.0, 0.0, &[]), 0.8));
        assert!(!overlaps(&a, &edge(0, 11.0, 20.0, 0.0, 0.0, &[]), 0.8));
    }

    #[test]
    fn edges_further_apart_than_twice_the_climb_do_not_match() {
        let a = edge(0, 0.0, 10.0, 0.0, 0.0, &[]);
        assert!(overlaps(&a, &edge(0, 0.0, 10.0, 1.5, 1.5, &[]), 0.8));
        assert!(!overlaps(&a, &edge(0, 0.0, 10.0, 1.7, 1.7, &[]), 0.8));
        assert!(!overlaps(&a, &edge(0, 0.0, 10.0, -1.7, -1.7, &[]), 0.8));
        // Segments that cross always match, even when both ends are far apart.
        let rising = edge(0, 0.0, 10.0, -5.0, 5.0, &[]);
        let falling = edge(0, 0.0, 10.0, 5.0, -5.0, &[]);
        assert!(overlaps(&rising, &falling, 0.8));
    }

    #[test]
    fn a_matched_pair_without_a_link_in_either_direction_is_unlinked() {
        let a_edge = |linked: &[(u32, u32)]| BorderTile {
            slot: 1,
            climb: 0.8,
            edges: vec![edge(4, 0.0, 10.0, 0.0, 0.0, linked)],
        };
        let b_edge = |linked: &[(u32, u32)]| BorderTile {
            slot: 2,
            climb: 0.8,
            edges: vec![edge(9, 0.0, 10.0, 0.0, 0.0, linked)],
        };
        let both = match_borders(&a_edge(&[(2, 9)]), &b_edge(&[(1, 4)]));
        assert_eq!((both.matched_edges, both.unlinked_edges), (1, 0));
        let only_a = match_borders(&a_edge(&[(2, 9)]), &b_edge(&[]));
        assert_eq!((only_a.matched_edges, only_a.unlinked_edges), (1, 1));
        let only_b = match_borders(&a_edge(&[]), &b_edge(&[(1, 4)]));
        assert_eq!((only_b.matched_edges, only_b.unlinked_edges), (1, 1));
        let wrong_poly = match_borders(&a_edge(&[(2, 8)]), &b_edge(&[(1, 4)]));
        assert_eq!(
            (wrong_poly.matched_edges, wrong_poly.unlinked_edges),
            (1, 1)
        );
        let none = match_borders(
            &a_edge(&[]),
            &BorderTile {
                slot: 2,
                climb: 0.8,
                edges: vec![edge(9, 20.0, 30.0, 0.0, 0.0, &[])],
            },
        );
        assert_eq!((none.matched_edges, none.unlinked_edges), (0, 0));
    }
}
