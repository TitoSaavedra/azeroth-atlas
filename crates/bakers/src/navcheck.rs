//! Raw-collision checks of a navmesh path, shared by the golden tests and the navmesh check command.
//!
//! The functions are pure: they read collision gathers and path samples and return the places where a path breaks
//! the collision. Heights are bias-corrected yards in frame F, as the navmesh queries return them.

use navmesh::BakeBox;

use crate::collision::TileCollision;
use crate::navsource::bins::TriangleBins;

/// A path segment that crosses a collision triangle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WallHit {
    /// Index of the segment: it runs from sample `segment` to sample `segment + 1`.
    pub segment: usize,
    /// The C1 triangle id inside the gather `tile` names.
    pub triangle: u32,
    /// Index of the gather in the `tcs` slice that was checked.
    pub tile: usize,
}

/// Tolerance of the segment-triangle test on the barycentric and segment parameters.
const HIT_EPSILON: f64 = 1e-9;

/// Segments whose direction is this close to the plane of a triangle (as the determinant) are parallel to it.
const PARALLEL_EPSILON: f64 = 1e-12;

/// Finds the segments between consecutive samples, raised by `clearance_yd`, that intersect a collision triangle.
///
/// # Arguments
///
/// * `tcs` - The gathers whose triangles block the path.
/// * `samples` - The path samples in frame F, in order.
/// * `clearance_yd` - How far every sample is raised before the test, in yards.
///
/// # Returns
///
/// One hit per `(segment, gather, triangle)`, ordered by segment, then gather, then triangle id. A segment that lies
/// in the plane of a triangle does not cross it. A gather whose triangles index outside its vertices is skipped. An
/// empty input gives an empty result.
#[must_use]
pub fn wall_hits(tcs: &[&TileCollision], samples: &[[f32; 3]], clearance_yd: f32) -> Vec<WallHit> {
    let bins: Vec<Option<TriangleBins<'_>>> =
        tcs.iter().map(|tc| TriangleBins::new(tc).ok()).collect();
    let mut hits = Vec::new();
    for (segment, pair) in samples.windows(2).enumerate() {
        let start = raised(pair[0], clearance_yd);
        let end = raised(pair[1], clearance_yd);
        let is_finite = start.iter().chain(&end).all(|value| value.is_finite());
        if !is_finite {
            continue;
        }
        let window = BakeBox {
            min_x: start[0].min(end[0]),
            min_y: start[1].min(end[1]),
            max_x: start[0].max(end[0]),
            max_y: start[1].max(end[1]),
        };
        for (tile, (tc, tile_bins)) in tcs.iter().zip(&bins).enumerate() {
            let Some(tile_bins) = tile_bins else {
                continue;
            };
            for triangle in tile_bins.in_box(&window) {
                let corners = corners_of(tc, triangle);
                let crosses = corners.is_some_and(|corners| crosses(start, end, &corners));
                if crosses {
                    hits.push(WallHit {
                        segment,
                        triangle,
                        tile,
                    });
                }
            }
        }
    }
    hits
}

/// Finds the steps of a path that drop more than the climb outside every link.
///
/// # Arguments
///
/// * `samples` - The path samples in frame F, in order.
/// * `climb_yd` - The largest drop that is not a cliff, in yards.
/// * `link_spans` - Ranges `(first, last)` of sample indices that a link covers, both ends included.
///
/// # Returns
///
/// The indices `i` where `samples[i].z - samples[i + 1].z > climb_yd` and the step from `i` to `i + 1` does not lie
/// inside any span, in ascending order. A drop of exactly `climb_yd` is not a cliff.
#[must_use]
pub fn cliff_drops(
    samples: &[[f32; 3]],
    climb_yd: f32,
    link_spans: &[(usize, usize)],
) -> Vec<usize> {
    let mut drops = Vec::new();
    for (index, pair) in samples.windows(2).enumerate() {
        let is_drop = pair[0][2] - pair[1][2] > climb_yd;
        let is_on_link = link_spans
            .iter()
            .any(|span| span.0 <= index && index < span.1);
        if is_drop && !is_on_link {
            drops.push(index);
        }
    }
    drops
}

/// A sample moved up by `clearance_yd`, in `f64`.
///
/// # Arguments
///
/// * `sample` - The sample as `[x, y, z]`.
/// * `clearance_yd` - How far to raise it, in yards.
///
/// # Returns
///
/// The raised sample.
fn raised(sample: [f32; 3], clearance_yd: f32) -> [f64; 3] {
    [
        f64::from(sample[0]),
        f64::from(sample[1]),
        f64::from(sample[2]) + f64::from(clearance_yd),
    ]
}

/// The corners of C1 triangle `id` in `f64`.
///
/// # Arguments
///
/// * `tc` - The gather.
/// * `id` - The C1 triangle id.
///
/// # Returns
///
/// The corners, `None` when an index is outside the lists.
fn corners_of(tc: &TileCollision, id: u32) -> Option<[[f64; 3]; 3]> {
    let triangle = tc.triangles.get(usize::try_from(id).ok()?)?;
    let mut corners = [[0.0f64; 3]; 3];
    for (slot, vertex) in corners.iter_mut().zip(triangle) {
        let position = tc.vertices.get(usize::try_from(*vertex).ok()?)?;
        *slot = position.map(f64::from);
    }
    Some(corners)
}

/// The difference of two vectors.
///
/// # Arguments
///
/// * `a` - The first vector.
/// * `b` - The vector to subtract.
///
/// # Returns
///
/// `a - b`.
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

/// The cross product of two vectors.
///
/// # Arguments
///
/// * `a` - The first vector.
/// * `b` - The second vector.
///
/// # Returns
///
/// `a x b`.
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

/// The dot product of two vectors.
///
/// # Arguments
///
/// * `a` - The first vector.
/// * `b` - The second vector.
///
/// # Returns
///
/// `a . b`.
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// Whether a segment meets a triangle, edges included (Moller-Trumbore on a bounded ray).
///
/// # Arguments
///
/// * `start` - The first end of the segment.
/// * `end` - The second end of the segment.
/// * `corners` - The triangle corners.
///
/// # Returns
///
/// `true` when the segment and the triangle share a point.
fn crosses(start: [f64; 3], end: [f64; 3], corners: &[[f64; 3]; 3]) -> bool {
    let direction = sub(end, start);
    let edge_1 = sub(corners[1], corners[0]);
    let edge_2 = sub(corners[2], corners[0]);
    let pivot = cross(direction, edge_2);
    let determinant = dot(edge_1, pivot);
    if determinant.abs() < PARALLEL_EPSILON {
        return false;
    }
    let inverse = 1.0 / determinant;
    let offset = sub(start, corners[0]);
    let u = inverse * dot(offset, pivot);
    if !(-HIT_EPSILON..=1.0 + HIT_EPSILON).contains(&u) {
        return false;
    }
    let carry = cross(offset, edge_1);
    let v = inverse * dot(direction, carry);
    if v < -HIT_EPSILON || u + v > 1.0 + HIT_EPSILON {
        return false;
    }
    let along = inverse * dot(edge_2, carry);
    (-HIT_EPSILON..=1.0 + HIT_EPSILON).contains(&along)
}

#[cfg(test)]
mod tests {
    use navmesh::{NavWorld, PathOutcome};

    use super::{cliff_drops, wall_hits};
    use crate::collision::TileCollision;
    use crate::navsource::testkit::{
        self, adt, bake_world, default_cost, path_between, pt, settings,
    };

    /// The world of the corridor scene.
    fn corridor_world(tc: &TileCollision) -> NavWorld {
        bake_world(&[(adt(), tc)], &[], &settings(8))
    }

    /// The samples every half yard along the path between two points of the corridor, as `[x, y, z]`.
    fn path_samples(world: &NavWorld, from: [f32; 2], to: [f32; 2]) -> Vec<[f32; 3]> {
        let outcome = path_between(
            world,
            pt(from[0], from[1], 0.0),
            pt(to[0], to[1], 0.0),
            1.0,
            &default_cost(),
        );
        let PathOutcome::Complete {
            corners, corridor, ..
        } = outcome
        else {
            panic!("the path is not complete: {outcome:?}");
        };
        assert!(
            corners.iter().any(|corner| corner.point.y > -62.5),
            "{corners:?}"
        );
        let query = world.query(4_096).unwrap();
        let samples = query.sample_heights(&corridor, &corners, 0.5).unwrap();
        samples
            .iter()
            .map(|sample| [sample.point.x, sample.point.y, sample.point.z])
            .collect()
    }

    #[test]
    fn g12_the_path_around_an_internal_wall_hits_nothing_and_a_straight_line_through_it_does() {
        let tc = testkit::corridor_scene();
        let world = corridor_world(&tc);
        let samples = path_samples(&world, [-100.0, -65.0], [-30.0, -65.0]);
        assert!(samples.len() > 100);
        assert!(wall_hits(&[&tc], &samples, 0.5).is_empty());
        let drawn = [[-100.0, -66.0, 0.0], [-30.0, -66.0, 0.0]];
        let hits = wall_hits(&[&tc], &drawn, 0.5);
        assert!(!hits.is_empty());
        // The floor takes triangles 0 and 1, the side walls 2 to 5 and the internal wall 6 and 7.
        assert!(
            hits.iter()
                .all(|hit| hit.segment == 0 && hit.tile == 0 && (6..=7).contains(&hit.triangle)),
            "{hits:?}"
        );
        assert!(cliff_drops(&samples, 0.8, &[]).is_empty());
    }

    #[test]
    fn the_clearance_lifts_the_segments_over_a_low_wall() {
        let tc = testkit::corridor_scene();
        let through = [[-100.0, -66.0, 3.0], [-30.0, -66.0, 3.0]];
        assert!(!wall_hits(&[&tc], &through, 0.0).is_empty());
        assert!(wall_hits(&[&tc], &through, 2.0).is_empty());
        let under = [[-100.0, -66.0, -1.0], [-30.0, -66.0, -1.0]];
        assert!(wall_hits(&[&tc], &under, 0.0).is_empty());
    }

    #[test]
    fn a_hit_names_the_gather_it_was_found_in_once_per_segment_gather_and_triangle() {
        let tc = testkit::corridor_scene();
        let drawn = [
            [-100.0, -66.0, 1.0],
            [-30.0, -66.0, 1.0],
            [-30.0, -64.0, 1.0],
            [-100.0, -64.0, 1.0],
        ];
        let single = wall_hits(&[&tc], &drawn, 0.0);
        let double = wall_hits(&[&tc, &tc], &drawn, 0.0);
        assert_eq!(double.len(), 2 * single.len());
        assert!(double.iter().any(|hit| hit.tile == 1));
        let segments: Vec<usize> = single.iter().map(|hit| hit.segment).collect();
        assert!(segments.windows(2).all(|pair| pair[0] <= pair[1]));
        assert!(segments.contains(&0) && segments.contains(&2));
        assert!(!segments.contains(&1));
        let mut keys: Vec<(usize, usize, u32)> = double
            .iter()
            .map(|h| (h.segment, h.tile, h.triangle))
            .collect();
        let before = keys.len();
        keys.sort_unstable();
        keys.dedup();
        assert_eq!(keys.len(), before);
    }

    #[test]
    fn a_segment_in_the_plane_of_a_triangle_does_not_cross_it() {
        let tc = testkit::corridor_scene();
        let along_floor = [[-100.0, -61.0, 0.0], [-30.0, -61.0, 0.0]];
        assert!(wall_hits(&[&tc], &along_floor, 0.0).is_empty());
    }

    #[test]
    fn empty_and_hostile_inputs_give_no_hits() {
        let tc = testkit::corridor_scene();
        assert!(wall_hits(&[], &[[0.0; 3], [1.0; 3]], 0.5).is_empty());
        assert!(wall_hits(&[&tc], &[], 0.5).is_empty());
        assert!(wall_hits(&[&tc], &[[-70.0, -66.0, 1.0]], 0.5).is_empty());
        let not_finite = [[-100.0, f32::NAN, 1.0], [-30.0, -66.0, 1.0]];
        assert!(wall_hits(&[&tc], &not_finite, 0.5).is_empty());
        let mut broken = testkit::corridor_scene();
        broken.triangles[0][0] = 9_999_999;
        let drawn = [[-100.0, -66.0, 1.0], [-30.0, -66.0, 1.0]];
        assert!(wall_hits(&[&broken], &drawn, 0.0).is_empty());
        assert!(!wall_hits(&[&broken, &tc], &drawn, 0.0).is_empty());
    }

    #[test]
    fn cliff_drops_flag_a_step_over_the_climb_outside_every_link_span() {
        let samples = [
            [0.0, 0.0, 3.0],
            [1.0, 0.0, 3.0],
            [2.0, 0.0, 1.5],
            [3.0, 0.0, 1.5],
            [4.0, 0.0, 0.0],
        ];
        assert_eq!(cliff_drops(&samples, 0.8, &[]), vec![1, 3]);
        assert_eq!(cliff_drops(&samples, 0.8, &[(3, 4)]), vec![1]);
        assert_eq!(
            cliff_drops(&samples, 0.8, &[(1, 2), (3, 4)]),
            Vec::<usize>::new()
        );
        // A span that stops at the start of a step does not cover it.
        assert_eq!(cliff_drops(&samples, 0.8, &[(2, 3)]), vec![1, 3]);
        assert_eq!(cliff_drops(&samples, 0.8, &[(0, 4)]), Vec::<usize>::new());
        // Only drops count: a climb of any height is not a cliff.
        let rising = [[0.0, 0.0, 0.0], [1.0, 0.0, 9.0]];
        assert!(cliff_drops(&rising, 0.8, &[]).is_empty());
    }

    #[test]
    fn cliff_drops_do_not_flag_a_drop_of_exactly_the_climb() {
        let at_climb = [[0.0, 0.0, 1.0], [1.0, 0.0, 0.5]];
        assert!(cliff_drops(&at_climb, 0.5, &[]).is_empty());
        let over_climb = [[0.0, 0.0, 1.0], [1.0, 0.0, 0.25]];
        assert_eq!(cliff_drops(&over_climb, 0.5, &[]), vec![0]);
        assert!(cliff_drops(&[], 0.5, &[]).is_empty());
        assert!(cliff_drops(&[[0.0; 3]], 0.5, &[(0, 0)]).is_empty());
    }
}
