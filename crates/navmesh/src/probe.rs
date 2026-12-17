//! A single-ADT view of a fresh bake: the surface over a point and the detail triangles of the ADT, for the overlay
//! encoder, the bake report and the verify pass.

use crate::area::SurfaceArea;
use crate::bake::AdtBake;
use crate::dnav::{DnavTile, parse_dnav};
use crate::error::NavError;
use crate::frame::{AdtKey, SubtileKey, WorldPoint, from_recast};
use crate::hash::sha256;
use crate::islands::IslandTable;
use crate::settings::NavSettings;
use crate::wnav::{encode_wnav, parse_wnav};
use crate::world::{BakedAdtSpec, Generation, NavWorld, WorldSpec};

/// A single-ADT view of a fresh bake: a world that holds the one ADT, with the detail meshes of its tiles.
///
/// The view is a bake-side tool and is never published: its file is encoded with a zero input hash and its islands
/// are the single-island table.
#[derive(Debug)]
pub struct AdtProbe {
    /// A world that holds the one ADT.
    world: NavWorld,
    /// The parsed tiles in sub-tile record order, sorted by `(sr, sc)`.
    tiles: Vec<(SubtileKey, DnavTile)>,
}

/// The polygon found over a point.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ProbeHit {
    /// Area of the polygon.
    pub area: SurfaceArea,
    /// Bias-corrected height of the surface over the point.
    pub z: f32,
    /// Whether the polygon is indoor; always false when the settings bake no indoor bits.
    pub indoor: bool,
}

/// One detail triangle of the ADT with the area and indoor bit of its polygon.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SurfaceTriangle {
    /// The corners in frame F, bias-corrected.
    pub v: [WorldPoint; 3],
    /// Area of the polygon.
    pub area: SurfaceArea,
    /// Whether the polygon is indoor.
    pub indoor: bool,
}

impl AdtProbe {
    /// Builds the view of `bake`: encodes it with a zero input hash, builds a world with
    /// [`IslandTable::single_island`] and makes the ADT resident.
    ///
    /// # Arguments
    /// `bake` is a fresh bake and `settings` the settings it was baked with.
    ///
    /// # Errors
    /// The errors of `encode_wnav`, `IslandTable::single_island`, `NavWorld::new`, `NavWorld::prepare` and
    /// `NavWorld::commit`; the structural errors of the Detour parse.
    pub fn new(bake: &AdtBake, settings: &NavSettings) -> Result<Self, NavError> {
        let bytes = encode_wnav(bake, settings, [0; 16])?;
        Self::from_wnav(bake.map_id, bake.adt, &bytes, settings)
    }

    /// Builds the single-ADT view from an encoded `WNAV` file: parses the file, builds a one-ADT world with
    /// [`IslandTable::single_island`], and commits the ADT so unfiltered surface and detail queries work across every
    /// [`SurfaceArea`] (including `Hazard`).
    ///
    /// # Arguments
    ///
    /// * `map_id` - Expected map id of the file.
    /// * `adt` - Expected ADT coordinate of the file.
    /// * `bytes` - Raw `WNAV` v1 bytes.
    /// * `settings` - Bake settings matching the file header.
    ///
    /// # Returns
    ///
    /// The probe with the ADT resident and its sub-tile detail meshes parsed.
    ///
    /// # Errors
    ///
    /// Returns [`NavError::InvalidSettings`] for invalid settings, the header/layout errors of `WNAV` parsing,
    /// [`NavError::WrongMap`], [`NavError::WrongAdt`], [`NavError::SettingsMismatch`], or the errors of
    /// [`IslandTable::single_island`], [`NavWorld::new`], [`NavWorld::prepare`], [`NavWorld::commit`] and Detour
    /// parsing.
    pub fn from_wnav(
        map_id: u32,
        adt: AdtKey,
        bytes: &[u8],
        settings: &NavSettings,
    ) -> Result<Self, NavError> {
        settings.validate()?;
        let parsed = parse_wnav(bytes)?;
        if parsed.header.map_id != map_id {
            return Err(NavError::WrongMap);
        }
        if parsed.header.adt != adt {
            return Err(NavError::WrongAdt);
        }
        if parsed.header.settings_hash != settings.settings_hash()
            || parsed.header.k != settings.subtiles_per_adt
        {
            return Err(NavError::SettingsMismatch);
        }
        let islands = IslandTable::single_island(map_id, &[(adt, bytes)])?;
        let mut heights: Option<(f32, f32)> = None;
        let mut tiles = Vec::with_capacity(parsed.records.len());
        for record in &parsed.records {
            heights = Some(match heights {
                Some((low, high)) => (low.min(record.z_min), high.max(record.z_max)),
                None => (record.z_min, record.z_max),
            });
            let key = SubtileKey {
                adt,
                sc: record.sc,
                sr: record.sr,
            };
            tiles.push((key, parse_dnav(record.dnav)?));
        }
        let (z_min, z_max) = heights.unwrap_or((0.0, 0.0));
        let spec = WorldSpec {
            map_id,
            settings: *settings,
            generation: Generation(0),
            z_min,
            z_max,
            baked: vec![BakedAdtSpec {
                adt,
                sha256: sha256(bytes),
                subtiles: parsed
                    .records
                    .iter()
                    .map(|record| (record.sc, record.sr))
                    .collect(),
            }],
            islands,
        };
        let mut world = NavWorld::new(spec)?;
        let prepared = world.prepare(adt, bytes.to_vec())?;
        world.commit(prepared)?;
        Ok(Self { world, tiles })
    }

    /// The polygon whose bias-corrected surface at `(x, y)` lies in `[ref_z - below, ref_z + above]` and is nearest
    /// to `ref_z`; `None` when there is none, when an input is not finite or when the library cannot answer. Every
    /// area is considered. Two surfaces at the same distance resolve to the higher one.
    #[must_use]
    pub fn surface_at(
        &self,
        x: f32,
        y: f32,
        ref_z: f32,
        below: f32,
        above: f32,
    ) -> Option<ProbeHit> {
        let inputs = [x, y, ref_z, below, above];
        if !inputs.iter().all(|value| value.is_finite()) {
            return None;
        }
        let hits = self
            .world
            .surfaces_at(x, y, ref_z - below, ref_z + above)
            .ok()?;
        let nearest = hits.into_iter().min_by(|a, b| {
            let by_distance = (a.z - ref_z).abs().total_cmp(&(b.z - ref_z).abs());
            by_distance
                .then_with(|| b.z.total_cmp(&a.z))
                .then_with(|| a.poly.cmp(&b.poly))
        })?;
        Some(ProbeHit {
            area: nearest.area,
            z: nearest.z,
            indoor: nearest.indoor,
        })
    }

    /// Every detail triangle of the ADT with its area and indoor bit, bias-corrected, in sub-tile record order
    /// (sorted by `(sr, sc)`), polygon order and detail triangle order. Off-mesh polygons have none.
    #[must_use]
    pub fn detail_triangles(&self) -> Vec<SurfaceTriangle> {
        let bias = self.world.settings().surface_bias_yd();
        let mut out = Vec::new();
        for (key, tile) in &self.tiles {
            for (index, poly) in tile.polys.iter().enumerate() {
                let Some(detail) = tile.detail_meshes.get(index) else {
                    continue;
                };
                let Ok(area) = SurfaceArea::from_id(poly.area) else {
                    continue;
                };
                let indoor = u32::try_from(index).is_ok_and(|at| self.world.is_indoor(*key, at));
                let corner = |at: u8| -> Option<WorldPoint> {
                    let vertex = if at < poly.vert_count {
                        let id = *poly.verts.get(usize::from(at))?;
                        *tile.verts.get(usize::from(id))?
                    } else {
                        let base = usize::try_from(detail.vert_base).ok()?;
                        let at = base + usize::from(at - poly.vert_count);
                        *tile.detail_verts.get(at)?
                    };
                    let point = from_recast(vertex);
                    Some(WorldPoint {
                        z: point.z - bias,
                        ..point
                    })
                };
                let first = usize::try_from(detail.tri_base).unwrap_or(usize::MAX);
                for tri in 0..usize::from(detail.tri_count) {
                    let Some(entry) = tile.detail_tris.get(first.saturating_add(tri)) else {
                        continue;
                    };
                    let corners = (corner(entry[0]), corner(entry[1]), corner(entry[2]));
                    if let (Some(a), Some(b), Some(c)) = corners {
                        out.push(SurfaceTriangle {
                            v: [a, b, c],
                            area,
                            indoor,
                        });
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::AdtProbe;
    use crate::area::SurfaceArea;
    use crate::error::NavError;
    use crate::settings::NavSettings;
    use crate::testkit::{self, HalfIndoor, Scene};

    /// The middle of the core box of sub-tile `(0, 0)` of the scene ADT.
    fn middle() -> (f32, f32) {
        let core = testkit::core_box(0, 0);
        (
            testkit::narrow(f64::midpoint(core.min_x, core.max_x)),
            testkit::narrow(f64::midpoint(core.min_y, core.max_y)),
        )
    }

    /// A probe of two stacked floors over sub-tile `(0, 0)`, at heights 0 and 6.
    fn two_levels() -> AdtProbe {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        scene.floor(x0, y0, x1, y1, 6.0);
        AdtProbe::new(&testkit::bake_ok(&scene, &settings), &settings).unwrap()
    }

    #[test]
    fn the_surface_nearest_to_the_reference_height_inside_the_band_wins() {
        let probe = two_levels();
        let (x, y) = middle();
        let low = probe.surface_at(x, y, 2.0, 3.0, 3.0).unwrap();
        assert!(low.z.abs() < 0.3, "{}", low.z);
        let high = probe.surface_at(x, y, 4.5, 3.0, 3.0).unwrap();
        assert!((high.z - 6.0).abs() < 0.3, "{}", high.z);
        // Both levels are inside the band; the nearer one wins.
        let both = probe.surface_at(x, y, 5.0, 6.0, 6.0).unwrap();
        assert!((both.z - 6.0).abs() < 0.3);
        assert_eq!(both.area, SurfaceArea::Ground);
        assert!(!both.indoor);
    }

    #[test]
    fn a_band_that_holds_no_surface_gives_none() {
        let probe = two_levels();
        let (x, y) = middle();
        assert!(probe.surface_at(x, y, 3.0, 1.0, 1.0).is_none());
        assert!(probe.surface_at(x, y, 20.0, 1.0, 1.0).is_none());
        assert!(probe.surface_at(x, y, -20.0, 1.0, 1.0).is_none());
        // The band edges are inclusive of the surface and exclusive of what lies beyond.
        assert!(probe.surface_at(x, y, 1.5, 1.0, 1.0).is_none());
        // A point away from every polygon.
        assert!(probe.surface_at(x + 5_000.0, y, 0.0, 10.0, 10.0).is_none());
    }

    #[test]
    fn inputs_that_are_not_finite_give_none() {
        let probe = two_levels();
        let (x, y) = middle();
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert!(probe.surface_at(bad, y, 0.0, 1.0, 1.0).is_none());
            assert!(probe.surface_at(x, bad, 0.0, 1.0, 1.0).is_none());
            assert!(probe.surface_at(x, y, bad, 1.0, 1.0).is_none());
            assert!(probe.surface_at(x, y, 0.0, bad, 1.0).is_none());
            assert!(probe.surface_at(x, y, 0.0, 1.0, bad).is_none());
        }
        assert!(probe.surface_at(x, y, 0.0, -2.0, -2.0).is_none());
    }

    #[test]
    fn every_area_is_considered() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let (x, y) = middle();
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        let square = [
            (x - 10.0, y - 10.0),
            (x + 10.0, y - 10.0),
            (x + 10.0, y + 10.0),
            (x - 10.0, y + 10.0),
        ];
        scene.paint(&square, -1.0, 1.0, SurfaceArea::Hazard);
        let probe = AdtProbe::new(&testkit::bake_ok(&scene, &settings), &settings).unwrap();
        let hit = probe.surface_at(x, y, 0.0, 1.0, 1.0).unwrap();
        assert_eq!(hit.area, SurfaceArea::Hazard);
        let outside = probe.surface_at(x + 40.0, y, 0.0, 1.0, 1.0).unwrap();
        assert_eq!(outside.area, SurfaceArea::Ground);
        let areas: Vec<SurfaceArea> = probe.detail_triangles().iter().map(|t| t.area).collect();
        assert!(areas.contains(&SurfaceArea::Hazard));
        assert!(areas.contains(&SurfaceArea::Ground));
    }

    /// The area in the plane of a triangle's corners.
    fn flat_area(t: &super::SurfaceTriangle) -> f64 {
        let [a, b, c] = t.v;
        let twice = f64::from(b.x - a.x) * f64::from(c.y - a.y)
            - f64::from(c.x - a.x) * f64::from(b.y - a.y);
        twice.abs() / 2.0
    }

    #[test]
    fn the_detail_triangles_cover_the_polygon_area_and_keep_record_polygon_and_triangle_order() {
        let settings = testkit::settings(1);
        let scene = testkit::floor_scene(testkit::adt(), &[(1, 0), (0, 0), (0, 1)], &settings);
        let bake = testkit::bake_ok(&scene, &settings);
        let probe = AdtProbe::new(&bake, &settings).unwrap();
        let triangles = probe.detail_triangles();

        let mut polygon_area = 0.0;
        let mut expected_triangles = 0usize;
        let mut blobs: Vec<_> = bake.subtiles.iter().map(|b| (b.sr, b.sc)).collect();
        blobs.sort_unstable();
        // The triangle order: sub-tile by (sr, sc), polygon, detail triangle.
        let mut sequence: Vec<(u8, u8, usize)> = Vec::new();
        for &(sr, sc) in &blobs {
            let tile = testkit::tile_of(&bake, sc, sr);
            for index in testkit::ground_polygons(&tile) {
                polygon_area += testkit::polygon_area(&tile, index);
                let detail = tile.detail_meshes[index];
                expected_triangles += usize::from(detail.tri_count);
                sequence.extend(std::iter::repeat_n(
                    (sr, sc, index),
                    usize::from(detail.tri_count),
                ));
            }
        }
        assert_eq!(triangles.len(), expected_triangles);
        let covered: f64 = triangles.iter().map(flat_area).sum();
        assert!(
            (covered - polygon_area).abs() <= polygon_area * 0.001,
            "{covered} against {polygon_area}"
        );

        // Each triangle lies in the polygon its position in the order names.
        for (triangle, &(sr, sc, index)) in triangles.iter().zip(&sequence) {
            let tile = testkit::tile_of(&bake, sc, sr);
            let [a, b, c] = triangle.v;
            let centre = ((a.x + b.x + c.x) / 3.0, (a.y + b.y + c.y) / 3.0);
            assert_eq!(testkit::polygon_at(&tile, centre.0, centre.1), Some(index));
            assert_eq!(triangle.area, SurfaceArea::Ground);
        }
    }

    #[test]
    fn two_surfaces_at_the_same_distance_resolve_to_the_higher_one() {
        let probe = two_levels();
        let (x, y) = middle();
        let hit = probe.surface_at(x, y, 3.0, 4.0, 4.0).unwrap();
        assert!((hit.z - 6.0).abs() < 0.3, "{}", hit.z);
    }

    #[test]
    fn the_probe_world_holds_one_island_and_off_mesh_polygons_have_no_triangles() {
        let settings = testkit::settings(1);
        let mut scene = Scene::new();
        let (ax, ay) = middle();
        let core = testkit::core_box(1, 0);
        let bx = testkit::narrow(f64::midpoint(core.min_x, core.max_x));
        let by = testkit::narrow(f64::midpoint(core.min_y, core.max_y));
        for (sc, z) in [(0, 0.0), (1, 6.0)] {
            let (x0, y0, x1, y1) = testkit::bordered(sc, 0, &settings);
            scene.floor(x0, y0, x1, y1, z);
        }
        scene.link(11, testkit::point(ax, ay, 0.0), testkit::point(bx, by, 6.0));
        let bake = testkit::bake_ok(&scene, &settings);
        let probe = AdtProbe::new(&bake, &settings).unwrap();
        assert_eq!(probe.world.islands().count(), 1);
        for (key, tile) in &probe.tiles {
            for index in 0..tile.polys.len() {
                let poly = u32::try_from(index).unwrap();
                assert_eq!(probe.world.islands().island(*key, poly), Some(0));
            }
        }
        let mut ground_triangles = 0usize;
        let mut off_mesh = 0usize;
        for blob in &bake.subtiles {
            let tile = testkit::tile_of(&bake, blob.sc, blob.sr);
            off_mesh += tile.polys.len() - testkit::ground_polygons(&tile).len();
            for index in testkit::ground_polygons(&tile) {
                ground_triangles += usize::from(tile.detail_meshes[index].tri_count);
            }
        }
        assert!(off_mesh > 0);
        assert_eq!(probe.detail_triangles().len(), ground_triangles);
    }

    #[test]
    fn the_triangle_heights_are_bias_corrected() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 3.0);
        let probe = AdtProbe::new(&testkit::bake_ok(&scene, &settings), &settings).unwrap();
        for triangle in probe.detail_triangles() {
            for corner in triangle.v {
                assert!((corner.z - 3.0).abs() < 0.1, "{}", corner.z);
            }
        }
    }

    #[test]
    fn indoor_bits_reach_the_hits_and_the_triangles() {
        let settings = NavSettings {
            indoor_bits: true,
            ..testkit::settings(1)
        };
        let scene = testkit::floor_scene(testkit::adt(), &[(0, 0), (1, 0)], &settings);
        let boundary = testkit::core_box(0, 0).min_y;
        let indoor = HalfIndoor::new(testkit::narrow(boundary));
        let outcome = crate::bake::bake_adt(
            &scene,
            Some(&indoor),
            1,
            testkit::adt(),
            &settings,
            &crate::bake::BakeLimits::default(),
        )
        .unwrap();
        let crate::bake::AdtBakeOutcome::Baked(bake) = outcome else {
            panic!("the bake is empty");
        };
        let probe = AdtProbe::new(&bake, &settings).unwrap();
        let triangles = probe.detail_triangles();
        let boundary = testkit::narrow(boundary);
        let mut saw_indoor = false;
        let mut saw_outdoor = false;
        for triangle in &triangles {
            let y = (triangle.v[0].y + triangle.v[1].y + triangle.v[2].y) / 3.0;
            if y < boundary - 1.0 {
                assert!(triangle.indoor);
                saw_indoor = true;
            }
            if y > boundary + 1.0 {
                assert!(!triangle.indoor);
                saw_outdoor = true;
            }
        }
        assert!(saw_indoor && saw_outdoor);
        let (x, _) = middle();
        let inside = probe.surface_at(x, boundary - 30.0, 0.0, 1.0, 1.0).unwrap();
        let outside = probe.surface_at(x, boundary + 30.0, 0.0, 1.0, 1.0).unwrap();
        assert!(inside.indoor);
        assert!(!outside.indoor);
    }

    #[test]
    fn a_probe_world_is_baked_from_a_zero_input_hash_file() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        let bake = testkit::bake_ok(&scene, &settings);
        let probe = AdtProbe::new(&bake, &settings).unwrap();
        let zero = crate::wnav::encode_wnav(&bake, &settings, [0; 16]).unwrap();
        let other = crate::wnav::encode_wnav(&bake, &settings, [1; 16]).unwrap();
        let baked = probe.world.baked_sha256(bake.adt);
        assert_eq!(baked, Some(crate::hash::sha256(&zero)));
        assert_ne!(baked, Some(crate::hash::sha256(&other)));
    }

    #[test]
    fn a_probe_refuses_settings_that_do_not_fit_the_bake() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        let bake = testkit::bake_ok(&scene, &settings);
        let other = NavSettings {
            subtiles_per_adt: 8,
            ..settings
        };
        assert!(AdtProbe::new(&bake, &other).is_err());
        let broken = NavSettings {
            subtiles_per_adt: 5,
            ..settings
        };
        assert!(matches!(
            AdtProbe::new(&bake, &broken),
            Err(NavError::InvalidSettings(_)
                | NavError::InvalidArgument(_)
                | NavError::BadLayout(_))
        ));
    }

    #[test]
    fn from_wnav_matches_new_on_surface_at_and_detail_triangles() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let (x, y) = middle();
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        let square = [
            (x - 10.0, y - 10.0),
            (x + 10.0, y - 10.0),
            (x + 10.0, y + 10.0),
            (x - 10.0, y + 10.0),
        ];
        scene.paint(&square, -1.0, 1.0, SurfaceArea::Hazard);
        let bake = testkit::bake_ok(&scene, &settings);
        let bytes = crate::wnav::encode_wnav(&bake, &settings, [7; 16]).unwrap();

        let from_bake = AdtProbe::new(&bake, &settings).unwrap();
        let from_bytes = AdtProbe::from_wnav(bake.map_id, bake.adt, &bytes, &settings).unwrap();

        assert_eq!(
            from_bytes.surface_at(x, y, 0.0, 1.0, 1.0).unwrap().area,
            SurfaceArea::Hazard
        );
        assert_eq!(
            from_bytes.surface_at(x, y, 0.0, 1.0, 1.0),
            from_bake.surface_at(x, y, 0.0, 1.0, 1.0)
        );
        assert_eq!(
            from_bytes.surface_at(x + 40.0, y, 0.0, 1.0, 1.0),
            from_bake.surface_at(x + 40.0, y, 0.0, 1.0, 1.0)
        );
        assert_eq!(
            from_bytes.surface_at(x, y, 10.0, 1.0, 1.0),
            from_bake.surface_at(x, y, 10.0, 1.0, 1.0)
        );
        assert!(!from_bytes.detail_triangles().is_empty());
        assert_eq!(from_bytes.detail_triangles(), from_bake.detail_triangles());
    }

    #[test]
    fn from_wnav_rejects_wrong_adt_wrong_map_settings_mismatch_and_bad_magic() {
        let settings = testkit::settings(1);
        let (x0, y0, x1, y1) = testkit::bordered(0, 0, &settings);
        let mut scene = Scene::new();
        scene.floor(x0, y0, x1, y1, 0.0);
        let bake = testkit::bake_ok(&scene, &settings);
        let bytes = crate::wnav::encode_wnav(&bake, &settings, [0; 16]).unwrap();

        let other_adt = crate::AdtKey::new(bake.adt.ax + 1, bake.adt.ay).unwrap();
        assert!(matches!(
            AdtProbe::from_wnav(bake.map_id, other_adt, &bytes, &settings),
            Err(NavError::WrongAdt)
        ));
        assert!(matches!(
            AdtProbe::from_wnav(bake.map_id + 1, bake.adt, &bytes, &settings),
            Err(NavError::WrongMap)
        ));
        let other_settings = NavSettings {
            subtiles_per_adt: 8,
            ..settings
        };
        assert!(matches!(
            AdtProbe::from_wnav(bake.map_id, bake.adt, &bytes, &other_settings),
            Err(NavError::SettingsMismatch)
        ));
        let mut bad_magic = bytes.clone();
        bad_magic[0] = b'X';
        assert!(matches!(
            AdtProbe::from_wnav(bake.map_id, bake.adt, &bad_magic, &settings),
            Err(NavError::BadMagic)
        ));
    }
}
