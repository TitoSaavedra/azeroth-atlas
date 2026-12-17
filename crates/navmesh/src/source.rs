//! The collision source seam of the bake: the traits a source implements and the sinks it pushes into.
//!
//! A source pushes triangles and paints into owned buffers that the bake validates as they arrive and replays into the
//! navigation library afterwards, so a rule broken by a source is reported as [`NavError::Input`] or
//! [`NavError::MemoryCap`] with its sub-tile, never as a library error.

use crate::area::SurfaceArea;
use crate::bake::classify_slope;
use crate::error::NavError;
use crate::frame::{BakeBox, SubtileKey, WorldPoint};
use crate::settings::NavSettings;

/// Triangles with a horizontal-plane area below this many square yards are dropped and counted.
const DEGENERATE_AREA_SQ_YD: f64 = 1e-6;
/// Bytes charged for one kept triangle, the price the library sink charges.
const TRIANGLE_BYTES: usize = 13;
/// Bytes charged for one kept paint besides its outline points.
const PAINT_BYTES: usize = 16;
/// Bytes charged for each outline point of a kept paint.
const PAINT_POINT_BYTES: usize = 12;
/// Fewest points of a paint outline.
const OUTLINE_MIN_POINTS: usize = 3;
/// Most points of a paint outline.
const OUTLINE_MAX_POINTS: usize = 8;
/// Cross products above `-CONVEX_EPSILON` count as a left turn or a straight line.
const CONVEX_EPSILON: f64 = 1e-6;

/// Bake inputs of one bordered box. For equal inputs and an equal box every method pushes equal items in equal order
/// with ascending ids.
pub trait CollisionSource: Sync {
    /// Solid triangles and then liquid surface triangles whose horizontal bounds touch `bounds`.
    ///
    /// # Errors
    /// `NavError::Input` when the sink rejects a triangle, `NavError::MemoryCap` when the sink is full, or an error of
    /// the source itself.
    fn triangles(&self, bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError>;

    /// Area paints touching `bounds`, in `PAINT_ORDER` and, inside one kind, in C1 order.
    ///
    /// # Errors
    /// `NavError::Input` when the sink rejects a paint, `NavError::MemoryCap` when the sink is full, or an error of
    /// the source itself.
    fn paints(&self, bounds: &BakeBox, out: &mut PaintOut) -> Result<(), NavError>;

    /// Off-mesh links whose end `a` lies inside `core` (half-open: `min <= v < max`).
    ///
    /// # Errors
    /// An error of the source.
    fn links(&self, core: &BakeBox, out: &mut Vec<OffMeshLink>) -> Result<(), NavError>;

    /// Lowest and highest z of any triangle or paint in `bounds`; `None` when there is none.
    ///
    /// # Errors
    /// An error of the source.
    fn z_range(&self, bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError>;
}

/// The indoor test of the indoor-bits step.
pub trait IndoorSource: Sync {
    /// True when the collision face under `p` within `max_dz` vertically belongs to an interior WMO group.
    ///
    /// # Errors
    /// An error of the source.
    fn is_indoor(&self, p: WorldPoint, max_dz: f32) -> Result<bool, NavError>;
}

/// An off-mesh link: a jump or lift from end `a` to end `b`.
#[derive(Clone, Debug, PartialEq)]
pub struct OffMeshLink {
    /// Id of the link, unique in the map.
    pub link_id: u32,
    /// Start end of the link; the sub-tile that holds it bakes the link.
    pub a: WorldPoint,
    /// Landing end of the link.
    pub b: WorldPoint,
    /// Radius of both ends in yards.
    pub radius_yd: f32,
    /// Whether the link can be taken from `b` to `a` as well.
    pub bidirectional: bool,
}

/// A triangle kept by [`TriangleOut`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct KeptTriangle {
    /// Id of the triangle.
    pub(crate) id: u64,
    /// Corners in frame F.
    pub(crate) corners: [WorldPoint; 3],
    /// Area of the triangle.
    pub(crate) area: SurfaceArea,
}

/// A paint kept by [`PaintOut`].
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct KeptPaint {
    /// Id of the paint.
    pub(crate) id: u64,
    /// Outline `(x, y)` in frame F, counter-clockwise seen from `+z`.
    pub(crate) outline: Vec<(f32, f32)>,
    /// Lowest span top that takes the area.
    pub(crate) z_min: f32,
    /// Highest span top that takes the area.
    pub(crate) z_max: f32,
    /// The painted area.
    pub(crate) area: SurfaceArea,
}

/// Whether the horizontal bounds `[lo, hi]` touch `window`, edges included.
fn touches(window: &BakeBox, lo: (f64, f64), hi: (f64, f64)) -> bool {
    lo.0 <= window.max_x && hi.0 >= window.min_x && lo.1 <= window.max_y && hi.1 >= window.min_y
}

/// Adds `bytes` to `used` and fails when the total passes `cap`.
fn charge(used: &mut usize, cap: usize, bytes: usize, sub: SubtileKey) -> Result<(), NavError> {
    let total = used.saturating_add(bytes);
    if total > cap {
        return Err(NavError::MemoryCap { sub });
    }
    *used = total;
    Ok(())
}

/// Checks that `id` is above the last id and records it.
fn check_ascending(last: &mut Option<u64>, id: u64, what: &str) -> Result<(), NavError> {
    let is_ascending = last.is_none_or(|previous| id > previous);
    if !is_ascending {
        return Err(NavError::Input(format!("{what} ids must ascend")));
    }
    *last = Some(id);
    Ok(())
}

/// Receives the triangles of one bordered box and checks each one.
///
/// Created by the bake; a [`CollisionSource`] only pushes into it.
#[derive(Debug)]
pub struct TriangleOut {
    /// Settings that classify the slope.
    settings: NavSettings,
    /// The sub-tile that is being baked.
    sub: SubtileKey,
    /// The box that was asked for; triangles outside it are dropped.
    window: BakeBox,
    /// Bytes the kept triangles may use.
    cap_bytes: usize,
    /// Bytes charged so far.
    used_bytes: usize,
    /// Id of the last triangle pushed.
    last_id: Option<u64>,
    /// Triangles kept, in push order.
    kept: Vec<KeptTriangle>,
    /// Degenerate triangles dropped.
    degenerate: u64,
}

impl TriangleOut {
    /// A sink for the triangles of `window`, charging them against `cap_bytes`.
    pub(crate) fn new(
        settings: NavSettings,
        sub: SubtileKey,
        window: BakeBox,
        cap_bytes: usize,
    ) -> Self {
        Self {
            settings,
            sub,
            window,
            cap_bytes,
            used_bytes: 0,
            last_id: None,
            kept: Vec::new(),
            degenerate: 0,
        }
    }

    /// Adds a triangle with a strictly ascending `id`. `forced = None` classifies the slope; a triangle above
    /// `max_slope_deg` is pushed as `Ground` and cleared by the library, so it still rasterises as an obstacle.
    /// Degenerate triangles (area below 1e-6 square yards) are dropped and counted. Triangles outside the box of the
    /// sink are dropped without a trace.
    ///
    /// # Errors
    /// `NavError::Input` for a non-ascending id or a non-finite vertex; `NavError::MemoryCap` when the sink is full.
    pub fn push(
        &mut self,
        id: u64,
        tri: [WorldPoint; 3],
        forced: Option<SurfaceArea>,
    ) -> Result<(), NavError> {
        check_ascending(&mut self.last_id, id, "triangle")?;
        let is_finite = tri
            .iter()
            .all(|p| p.x.is_finite() && p.y.is_finite() && p.z.is_finite());
        if !is_finite {
            return Err(NavError::Input("triangle vertex is not finite".to_string()));
        }
        if triangle_area_sq_yd(&tri) < DEGENERATE_AREA_SQ_YD {
            self.degenerate += 1;
            return Ok(());
        }
        let (lo, hi) = horizontal_bounds(tri.iter().map(|p| (f64::from(p.x), f64::from(p.y))));
        if !touches(&self.window, lo, hi) {
            return Ok(());
        }
        charge(
            &mut self.used_bytes,
            self.cap_bytes,
            TRIANGLE_BYTES,
            self.sub,
        )?;
        let area = forced
            .unwrap_or_else(|| classify_slope(&tri, &self.settings).unwrap_or(SurfaceArea::Ground));
        self.kept.push(KeptTriangle {
            id,
            corners: tri,
            area,
        });
        Ok(())
    }

    /// Number of degenerate triangles dropped so far.
    #[must_use]
    pub fn degenerate_dropped(&self) -> u64 {
        self.degenerate
    }

    /// The triangles kept, in push order.
    pub(crate) fn kept(&self) -> &[KeptTriangle] {
        &self.kept
    }
}

/// Area of the triangle in square yards, from the 3D cross product.
fn triangle_area_sq_yd(tri: &[WorldPoint; 3]) -> f64 {
    let edge = |from: &WorldPoint, to: &WorldPoint| {
        [
            f64::from(to.x) - f64::from(from.x),
            f64::from(to.y) - f64::from(from.y),
            f64::from(to.z) - f64::from(from.z),
        ]
    };
    let e0 = edge(&tri[0], &tri[1]);
    let e1 = edge(&tri[0], &tri[2]);
    let cross = [
        e0[1] * e1[2] - e0[2] * e1[1],
        e0[2] * e1[0] - e0[0] * e1[2],
        e0[0] * e1[1] - e0[1] * e1[0],
    ];
    let length = (cross[0] * cross[0] + cross[1] * cross[1] + cross[2] * cross[2]).sqrt();
    0.5 * length
}

/// Lowest and highest `(x, y)` of `points`.
fn horizontal_bounds(points: impl Iterator<Item = (f64, f64)>) -> ((f64, f64), (f64, f64)) {
    let mut lo = (f64::INFINITY, f64::INFINITY);
    let mut hi = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    for (x, y) in points {
        lo = (lo.0.min(x), lo.1.min(y));
        hi = (hi.0.max(x), hi.1.max(y));
    }
    (lo, hi)
}

/// Receives the area paints of one bordered box and checks each one.
///
/// Created by the bake; a [`CollisionSource`] only pushes into it.
#[derive(Debug)]
pub struct PaintOut {
    /// The sub-tile that is being baked.
    sub: SubtileKey,
    /// The box that was asked for; paints outside it are dropped.
    window: BakeBox,
    /// Bytes the kept paints may use.
    cap_bytes: usize,
    /// Bytes charged so far.
    used_bytes: usize,
    /// Id of the last paint pushed.
    last_id: Option<u64>,
    /// Paints kept, in push order.
    kept: Vec<KeptPaint>,
}

impl PaintOut {
    /// A sink for the paints of `window`, charging them against `cap_bytes`.
    pub(crate) fn new(sub: SubtileKey, window: BakeBox, cap_bytes: usize) -> Self {
        Self {
            sub,
            window,
            cap_bytes,
            used_bytes: 0,
            last_id: None,
            kept: Vec::new(),
        }
    }

    /// Adds a convex prism: `outline` (3 to 8 points, any winding; stored counter-clockwise from `+z`), and the band of
    /// span tops `[z_min, z_max]` that take `area`. Paints outside the box of the sink are dropped without a trace.
    ///
    /// # Errors
    /// `NavError::Input` for a non-ascending id, a non-convex or degenerate outline, `z_min > z_max`, a non-finite
    /// value or `area == Elevator`; `NavError::MemoryCap` when the sink is full.
    pub fn push(
        &mut self,
        id: u64,
        outline: &[(f32, f32)],
        z_min: f32,
        z_max: f32,
        area: SurfaceArea,
    ) -> Result<(), NavError> {
        check_ascending(&mut self.last_id, id, "paint")?;
        if area == SurfaceArea::Elevator {
            return Err(NavError::Input(
                "a paint cannot take the Elevator area".to_string(),
            ));
        }
        let heights_ok = z_min.is_finite() && z_max.is_finite() && z_min <= z_max;
        if !heights_ok {
            return Err(NavError::Input(
                "paint heights must be finite with z_min <= z_max".to_string(),
            ));
        }
        let counter_clockwise = convex_counter_clockwise(outline)?;
        let (lo, hi) = horizontal_bounds(
            counter_clockwise
                .iter()
                .map(|p| (f64::from(p.0), f64::from(p.1))),
        );
        if !touches(&self.window, lo, hi) {
            return Ok(());
        }
        let bytes = PAINT_BYTES + PAINT_POINT_BYTES * counter_clockwise.len();
        charge(&mut self.used_bytes, self.cap_bytes, bytes, self.sub)?;
        self.kept.push(KeptPaint {
            id,
            outline: counter_clockwise,
            z_min,
            z_max,
            area,
        });
        Ok(())
    }

    /// The paints kept, in push order.
    pub(crate) fn kept(&self) -> &[KeptPaint] {
        &self.kept
    }
}

/// The outline as a convex polygon wound counter-clockwise from `+z`.
///
/// # Errors
/// `NavError::Input` for fewer than 3 or more than 8 points, a non-finite point, a degenerate outline or one that is
/// not convex.
fn convex_counter_clockwise(outline: &[(f32, f32)]) -> Result<Vec<(f32, f32)>, NavError> {
    let count = outline.len();
    if !(OUTLINE_MIN_POINTS..=OUTLINE_MAX_POINTS).contains(&count) {
        return Err(NavError::Input(
            "paint outline needs 3 to 8 points".to_string(),
        ));
    }
    if outline.iter().any(|p| !p.0.is_finite() || !p.1.is_finite()) {
        return Err(NavError::Input("paint point is not finite".to_string()));
    }
    let points: Vec<(f64, f64)> = outline
        .iter()
        .map(|p| (f64::from(p.0), f64::from(p.1)))
        .collect();
    let twice_area = signed_twice_area(&points);
    if twice_area.abs() < 2.0 * DEGENERATE_AREA_SQ_YD {
        return Err(NavError::Input("paint outline is degenerate".to_string()));
    }
    let mut wound = outline.to_vec();
    if twice_area < 0.0 {
        wound.reverse();
    }
    let ordered: Vec<(f64, f64)> = wound
        .iter()
        .map(|p| (f64::from(p.0), f64::from(p.1)))
        .collect();
    if !is_convex(&ordered) {
        return Err(NavError::Input("paint outline is not convex".to_string()));
    }
    Ok(wound)
}

/// Shoelace sum of the polygon: twice its signed area, positive when counter-clockwise.
fn signed_twice_area(points: &[(f64, f64)]) -> f64 {
    let mut sum = 0.0;
    for (index, p) in points.iter().enumerate() {
        let q = points[(index + 1) % points.len()];
        sum += p.0 * q.1 - q.0 * p.1;
    }
    sum
}

/// Whether every point of the counter-clockwise polygon lies on or left of every edge.
fn is_convex(points: &[(f64, f64)]) -> bool {
    let count = points.len();
    for index in 0..count {
        let from = points[index];
        let to = points[(index + 1) % count];
        let edge = (to.0 - from.0, to.1 - from.1);
        for other in points {
            let offset = (other.0 - from.0, other.1 - from.1);
            let cross = edge.0 * offset.1 - edge.1 * offset.0;
            if cross < -CONVEX_EPSILON {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::{PaintOut, TriangleOut};
    use crate::area::SurfaceArea;
    use crate::error::NavError;
    use crate::frame::{AdtKey, BakeBox, SubtileKey, WorldPoint};
    use crate::testkit;

    /// A sub-tile key for the sinks under test.
    fn sub() -> SubtileKey {
        SubtileKey {
            adt: AdtKey { ax: 32, ay: 32 },
            sc: 0,
            sr: 0,
        }
    }

    /// A window that holds every point the tests use.
    fn window() -> BakeBox {
        BakeBox {
            min_x: -100.0,
            min_y: -100.0,
            max_x: 100.0,
            max_y: 100.0,
        }
    }

    /// A point on the floor.
    fn at(x: f32, y: f32, z: f32) -> WorldPoint {
        WorldPoint { x, y, z }
    }

    /// A counter-clockwise triangle of 0.5 square yards.
    fn small_triangle() -> [WorldPoint; 3] {
        [at(0.0, 0.0, 0.0), at(1.0, 0.0, 0.0), at(0.0, 1.0, 0.0)]
    }

    /// A sink for triangles with the cap given.
    fn triangle_sink(cap: usize) -> TriangleOut {
        TriangleOut::new(testkit::settings(1), sub(), window(), cap)
    }

    /// A sink for paints with a large cap.
    fn paint_sink() -> PaintOut {
        PaintOut::new(sub(), window(), 1 << 20)
    }

    /// The Input message of a result, or a failure when it is not an `Input` error.
    fn input_message(result: Result<(), NavError>) -> String {
        match result {
            Err(NavError::Input(message)) => message,
            other => panic!("expected an Input error, got {other:?}"),
        }
    }

    #[test]
    fn triangle_ids_must_ascend() {
        let mut out = triangle_sink(1 << 20);
        out.push(5, small_triangle(), None).unwrap();
        let repeated = input_message(out.push(5, small_triangle(), None));
        assert!(repeated.contains("ascend"), "{repeated}");
        let lower = input_message(out.push(4, small_triangle(), None));
        assert!(lower.contains("ascend"), "{lower}");
        out.push(6, small_triangle(), None).unwrap();
        assert_eq!(out.kept().len(), 2);
    }

    #[test]
    fn non_finite_vertices_are_rejected() {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for slot in 0..3 {
                let mut tri = small_triangle();
                tri[slot].z = bad;
                let mut out = triangle_sink(1 << 20);
                let message = input_message(out.push(1, tri, None));
                assert!(message.contains("finite"), "{message}");
                assert!(out.kept().is_empty());
            }
        }
    }

    #[test]
    fn degenerate_triangles_are_dropped_and_counted() {
        let mut out = triangle_sink(1 << 20);
        let line = [at(0.0, 0.0, 0.0), at(1.0, 0.0, 0.0), at(2.0, 0.0, 0.0)];
        let sliver = [at(0.0, 0.0, 0.0), at(1.0, 0.0, 0.0), at(0.5, 1e-7, 0.0)];
        let point = [at(1.0, 1.0, 1.0); 3];
        out.push(1, line, None).unwrap();
        out.push(2, sliver, None).unwrap();
        out.push(3, point, None).unwrap();
        out.push(4, small_triangle(), None).unwrap();
        assert_eq!(out.degenerate_dropped(), 3);
        assert_eq!(out.kept().len(), 1);
    }

    #[test]
    fn a_degenerate_triangle_still_spends_its_id() {
        let mut out = triangle_sink(1 << 20);
        out.push(7, [at(0.0, 0.0, 0.0); 3], None).unwrap();
        let message = input_message(out.push(7, small_triangle(), None));
        assert!(message.contains("ascend"), "{message}");
    }

    #[test]
    fn triangles_outside_the_window_are_dropped_silently() {
        let mut out = triangle_sink(1 << 20);
        let far = [
            at(500.0, 0.0, 0.0),
            at(501.0, 0.0, 0.0),
            at(500.0, 1.0, 0.0),
        ];
        out.push(1, far, None).unwrap();
        assert!(out.kept().is_empty());
        assert_eq!(out.degenerate_dropped(), 0);
    }

    #[test]
    fn triangles_classify_the_slope_unless_forced() {
        let mut out = triangle_sink(1 << 20);
        out.push(1, small_triangle(), None).unwrap();
        out.push(2, small_triangle(), Some(SurfaceArea::ShallowWater))
            .unwrap();
        let wall = [at(0.0, 0.0, 0.0), at(1.0, 0.0, 0.0), at(0.0, 0.0, 1.0)];
        out.push(3, wall, None).unwrap();
        let areas: Vec<SurfaceArea> = out.kept().iter().map(|t| t.area).collect();
        assert_eq!(
            areas,
            [
                SurfaceArea::Ground,
                SurfaceArea::ShallowWater,
                SurfaceArea::Ground
            ]
        );
    }

    #[test]
    fn a_full_triangle_sink_reports_the_memory_cap_with_the_sub_tile() {
        let mut out = triangle_sink(26);
        out.push(1, small_triangle(), None).unwrap();
        out.push(2, small_triangle(), None).unwrap();
        let result = out.push(3, small_triangle(), None);
        assert!(
            matches!(result, Err(NavError::MemoryCap { sub: s }) if s == sub()),
            "{result:?}"
        );
    }

    /// A unit square outline.
    fn square() -> Vec<(f32, f32)> {
        vec![(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
    }

    #[test]
    fn paint_outlines_are_stored_counter_clockwise_whatever_the_winding() {
        let mut out = paint_sink();
        let clockwise: Vec<(f32, f32)> = square().into_iter().rev().collect();
        out.push(1, &clockwise, 0.0, 1.0, SurfaceArea::Hazard)
            .unwrap();
        out.push(2, &square(), 0.0, 1.0, SurfaceArea::Hazard)
            .unwrap();
        for paint in out.kept() {
            let points: Vec<(f64, f64)> = paint
                .outline
                .iter()
                .map(|p| (f64::from(p.0), f64::from(p.1)))
                .collect();
            assert!(super::signed_twice_area(&points) > 0.0);
        }
    }

    #[test]
    fn paint_rules_are_enforced() {
        let mut out = paint_sink();
        out.push(5, &square(), 0.0, 1.0, SurfaceArea::DeepWater)
            .unwrap();
        let repeated = out.push(5, &square(), 0.0, 1.0, SurfaceArea::DeepWater);
        assert!(input_message(repeated).contains("ascend"));

        let mut out = paint_sink();
        let reversed_band = out.push(1, &square(), 2.0, 1.0, SurfaceArea::Hazard);
        assert!(input_message(reversed_band).contains("z_min"));
        let nan_band = out.push(2, &square(), f32::NAN, 1.0, SurfaceArea::Hazard);
        assert!(input_message(nan_band).contains("z_min"));
        let elevator = out.push(3, &square(), 0.0, 1.0, SurfaceArea::Elevator);
        assert!(input_message(elevator).contains("Elevator"));

        let two_points = out.push(4, &square()[..2], 0.0, 1.0, SurfaceArea::Hazard);
        assert!(input_message(two_points).contains("3 to 8"));
        let nine: Vec<(f32, f32)> = (0..9)
            .map(|i| {
                let angle = f64::from(i) * std::f64::consts::TAU / 9.0;
                #[allow(clippy::cast_possible_truncation, reason = "test geometry")]
                (angle.cos() as f32, angle.sin() as f32)
            })
            .collect();
        let too_many = out.push(5, &nine, 0.0, 1.0, SurfaceArea::Hazard);
        assert!(input_message(too_many).contains("3 to 8"));
        let nan_point = out.push(
            6,
            &[(0.0, 0.0), (1.0, 0.0), (f32::NAN, 1.0)],
            0.0,
            1.0,
            SurfaceArea::Hazard,
        );
        assert!(input_message(nan_point).contains("finite"));
        let flat = out.push(
            7,
            &[(0.0, 0.0), (1.0, 0.0), (2.0, 0.0)],
            0.0,
            1.0,
            SurfaceArea::Hazard,
        );
        assert!(input_message(flat).contains("degenerate"));
    }

    #[test]
    fn non_convex_outlines_are_rejected() {
        let mut out = paint_sink();
        let arrow = [(0.0, 0.0), (2.0, 0.0), (1.0, 0.5), (2.0, 2.0), (0.0, 2.0)];
        let result = out.push(1, &arrow, 0.0, 1.0, SurfaceArea::Hazard);
        assert!(input_message(result).contains("convex"));
        let star: Vec<(f32, f32)> = [0u8, 2, 4, 1, 3]
            .iter()
            .map(|&i| {
                let angle = f64::from(i) * std::f64::consts::TAU / 5.0;
                #[allow(clippy::cast_possible_truncation, reason = "test geometry")]
                (angle.cos() as f32, angle.sin() as f32)
            })
            .collect();
        let result = out.push(2, &star, 0.0, 1.0, SurfaceArea::Hazard);
        assert!(input_message(result).contains("convex"));
        assert!(out.kept().is_empty());
    }

    #[test]
    fn paints_outside_the_window_are_dropped_and_a_full_sink_reports_the_cap() {
        let mut out = paint_sink();
        let far: Vec<(f32, f32)> = square().iter().map(|p| (p.0 + 900.0, p.1)).collect();
        out.push(1, &far, 0.0, 1.0, SurfaceArea::Hazard).unwrap();
        assert!(out.kept().is_empty());

        let mut tight = PaintOut::new(sub(), window(), 70);
        tight
            .push(1, &square(), 0.0, 1.0, SurfaceArea::Hazard)
            .unwrap();
        let result = tight.push(2, &square(), 0.0, 1.0, SurfaceArea::Hazard);
        assert!(
            matches!(result, Err(NavError::MemoryCap { .. })),
            "{result:?}"
        );
    }

    /// A tiny deterministic generator for the fuzz test.
    struct Xorshift(u64);

    impl Xorshift {
        /// The next value.
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        /// A float that is often awkward: huge, tiny, infinite or not a number.
        fn awkward_float(&mut self) -> f32 {
            match self.next() % 8 {
                0 => f32::NAN,
                1 => f32::INFINITY,
                2 => f32::NEG_INFINITY,
                3 => f32::MAX,
                4 => f32::MIN_POSITIVE,
                5 => 0.0,
                _ => {
                    #[allow(clippy::cast_precision_loss, reason = "fuzz value")]
                    let unit = (self.next() % 20_001) as f32 / 100.0 - 100.0;
                    unit
                }
            }
        }
    }

    #[test]
    fn sinks_survive_arbitrary_floats_and_never_keep_a_non_finite_item() {
        let mut rng = Xorshift(0x9e37_79b9_7f4a_7c15);
        let mut triangles = triangle_sink(1 << 20);
        let mut paints = paint_sink();
        for id in 0..2_000u64 {
            let tri = [(); 3].map(|()| {
                at(
                    rng.awkward_float(),
                    rng.awkward_float(),
                    rng.awkward_float(),
                )
            });
            let forced = (rng.next() % 3 == 0).then_some(SurfaceArea::Fatigue);
            let _ = triangles.push(id, tri, forced);
            let count = usize::try_from(rng.next() % 11).unwrap();
            let outline: Vec<(f32, f32)> = (0..count)
                .map(|_| (rng.awkward_float(), rng.awkward_float()))
                .collect();
            let _ = paints.push(
                id,
                &outline,
                rng.awkward_float(),
                rng.awkward_float(),
                SurfaceArea::Impassable,
            );
        }
        let finite = |p: &WorldPoint| p.x.is_finite() && p.y.is_finite() && p.z.is_finite();
        assert!(
            triangles
                .kept()
                .iter()
                .all(|t| t.corners.iter().all(finite))
        );
        assert!(paints.kept().iter().all(|p| {
            p.z_min <= p.z_max && p.outline.iter().all(|v| v.0.is_finite() && v.1.is_finite())
        }));
    }
}
