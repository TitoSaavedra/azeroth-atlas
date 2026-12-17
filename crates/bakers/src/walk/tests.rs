//! Tests of the `WWLK` encoder, the decoder and the golden fixture, through the public functions.

use std::sync::OnceLock;

use navmesh::{AdtProbe, NavSettings, OffMeshLink, SurfaceArea, TILE_YD};

use super::golden::{golden_json, golden_wwlk};
use super::raster::{decode_runs, encode_runs};
use super::{
    SOURCE_MISS, SOURCE_NONE, TexelGrid, WalkError, WalkInput, decode_wwlk, decode_wwlk_raster,
    encode_wwlk, quantise, read_wwlk_header, texel_index, write_header,
};
use crate::collision::{
    LiquidClass, LiquidSource, PlacementKind, PlacementRow, TileCollision, TriangleSource,
};
use crate::navsource::bins::plane_height;
use crate::navsource::testkit::{
    self, GROUND_AREA, MAP, Rect, Scene, TILE, adt, adt_source, liquid_cell,
};

/// The committed fixture bytes.
const FIXTURE_BYTES: &[u8] = include_bytes!("../../tests/fixtures/wwlk/synthetic-v1.wwlk");

/// The committed fixture expectation.
const FIXTURE_JSON: &str = include_str!("../../tests/fixtures/wwlk/synthetic-v1.json");

/// The golden bytes, built once.
fn golden() -> &'static Vec<u8> {
    static GOLDEN: OnceLock<Vec<u8>> = OnceLock::new();
    GOLDEN.get_or_init(golden_wwlk)
}

/// The index of the first byte where two slices differ.
fn first_difference(a: &[u8], b: &[u8]) -> Option<usize> {
    let shared = a.len().min(b.len());
    (0..shared)
        .find(|at| a[*at] != b[*at])
        .or((a.len() != b.len()).then_some(shared))
}

/// The input of one file over a scene gather.
fn input<'a>(
    tc: &'a TileCollision,
    probe: Option<&'a AdtProbe>,
    links: &'a [OffMeshLink],
    settings: &'a NavSettings,
) -> WalkInput<'a> {
    WalkInput {
        map_id: MAP,
        adt: adt(),
        world_cell: (3, 4),
        tc,
        probe,
        links,
        wnav_sha256: probe.map(|_| [7u8; 32]),
        settings,
    }
}

/// A WMO placement row.
fn wmo_row(unique_id: u32) -> PlacementRow {
    PlacementRow {
        kind: PlacementKind::Wmo,
        unique_id,
        file_id: 900 + unique_id,
        position: [-60.0, -60.0, 1.5],
        rotation_deg: [0.0; 3],
        scale: 1.0,
        raw_scale: 1024,
        flags: 0,
        doodad_set: 0,
        stored_bounds: Some(([-70.0, -70.0, -1.0], [-50.0, -45.0, 9.0])),
        stored_extent_yd: Some(25.0),
        collision_bounds: ([-70.0, -70.0, -1.0], [-50.0, -45.0, 9.0]),
    }
}

/// Marks the triangles from `from` on as faces of WMO placement 0 and group `group`.
fn tag_wmo(tc: &mut TileCollision, range: std::ops::Range<usize>, group: u16) {
    for source in &mut tc.sources[range] {
        *source = TriangleSource::Wmo {
            placement: 0,
            group,
            group_flags: 0,
            face: 0,
        };
    }
}

/// The classes that disagree with the probe at the reference height of their texel.
fn raster_mismatches(tc: &TileCollision, probe: &AdtProbe, settings: &NavSettings) -> usize {
    let out = encode_wwlk(&input(tc, Some(probe), &[], settings)).unwrap();
    let classes = decode_wwlk_raster(&out.bytes).unwrap();
    let grid = TexelGrid::new(tc, adt(), settings).unwrap();
    let climb = f32::from(settings.climb_cells) * settings.cell_height_yd;
    let mut mismatches = 0;
    for row in 0..512u16 {
        for col in 0..512u16 {
            let ((x, y), reference) = grid.reference(row, col);
            let class = classes[usize::from(row) * 512 + usize::from(col)];
            let hit = reference.and_then(|r| probe.surface_at(x, y, r, 0.5, climb + 0.5));
            let is_right = match hit {
                Some(hit) => class == hit.area as u8,
                None => [0, 16, 17, 18].contains(&class),
            };
            if !is_right {
                mismatches += 1;
            }
        }
    }
    mismatches
}

#[test]
fn g26_the_river_scene_raster_agrees_with_the_probe() {
    let settings = testkit::settings(1);
    let mut tc = testkit::river_scene();
    tc.placements.push(wmo_row(1));
    let end = tc.sources.len();
    tag_wmo(&mut tc, end - 6..end, 0);
    let probe = testkit::probe(&tc, &settings);
    assert_eq!(raster_mismatches(&tc, &probe, &settings), 0);
}

#[test]
fn g26_the_tunnel_scene_has_hole_texels_and_the_tunnel_in_the_surfaces_mesh() {
    let settings = testkit::settings(1);
    let mut tc = testkit::tunnel_scene();
    tc.placements.push(wmo_row(1));
    let end = tc.sources.len();
    tag_wmo(&mut tc, end - 4..end, 0);
    let probe = testkit::probe(&tc, &settings);
    assert_eq!(raster_mismatches(&tc, &probe, &settings), 0);
    let out = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    let classes = decode_wwlk_raster(&out.bytes).unwrap();
    // The hole cells (row 0, columns 0 and 1 of chunk 0) lie north of the ground: no polygon, hole bit set.
    for row in 0..4 {
        for col in 0..8 {
            assert_eq!(classes[row * 512 + col], 17, "texel {row} {col}");
        }
    }
    let file = decode_wwlk(&out.bytes).unwrap();
    let tunnel: Vec<usize> = (0..file.indices.len())
        .filter(|at| {
            file.indices[*at]
                .iter()
                .all(|vertex| file.vertices[*vertex as usize].2 < -13.0)
        })
        .collect();
    assert!(!tunnel.is_empty());
    for at in tunnel {
        let row = file.sources[at] as usize;
        assert_eq!((file.rows[row].kind, file.rows[row].group), (1, 0));
    }
}

#[test]
fn g26_the_lake_scene_raster_agrees_with_the_probe() {
    let settings = testkit::settings(1);
    let tc = testkit::lake_scene();
    let probe = testkit::probe(&tc, &settings);
    assert_eq!(raster_mismatches(&tc, &probe, &settings), 0);
}

#[test]
fn g27_the_golden_bytes_equal_the_committed_fixture() {
    let difference = first_difference(golden(), FIXTURE_BYTES);
    assert!(
        difference.is_none(),
        "the golden file differs from the fixture at byte {difference:?}"
    );
}

#[test]
fn g27_one_changed_fixture_byte_is_found() {
    let mut changed = FIXTURE_BYTES.to_vec();
    changed[100] ^= 1;
    assert_eq!(first_difference(golden(), &changed), Some(100));
    assert_eq!(first_difference(&[1, 2], &[1, 2, 3]), Some(2));
}

#[test]
fn g27_the_golden_json_equals_the_committed_expectation() {
    let expected = FIXTURE_JSON.replace("\r\n", "\n");
    let made = golden_json(FIXTURE_BYTES);
    assert!(
        made == expected,
        "the generated JSON differs from the fixture"
    );
    assert!(!made.contains('\r'));
}

#[test]
fn the_golden_raster_holds_every_class_of_the_format() {
    let classes = decode_wwlk_raster(golden()).unwrap();
    for class in [0u8, 1, 2, 3, 4, 5, 7, 8, 16, 17, 18] {
        assert!(classes.contains(&class), "class {class} is missing");
    }
    assert!(!classes.contains(&6));
}

#[test]
fn the_golden_file_holds_the_bridge_tunnel_doodad_m2_and_link() {
    let file = decode_wwlk(golden()).unwrap();
    let kinds: Vec<(u8, u16)> = file.rows.iter().map(|row| (row.kind, row.group)).collect();
    assert_eq!(kinds, vec![(1, 0), (1, 1), (2, 0), (3, 0xFFFF)]);
    assert_eq!(file.links.len(), 1);
    assert_eq!(file.links[0].link_id, 11);
    assert_eq!(file.links[0].area, 6);
    assert!(
        file.vertices
            .iter()
            .any(|vertex| (vertex.2 - 2.0).abs() < 1e-3)
    );
    assert!(
        file.vertices
            .iter()
            .any(|vertex| (vertex.2 + 14.0).abs() < 1e-3)
    );
    assert_eq!(file.header.map_id, 4242);
    assert_eq!((file.header.wx, file.header.wy), (7, 9));
}

#[test]
fn a_doodad_row_cites_its_parent_wmo_and_an_m2_row_has_no_group_and_nan_bounds() {
    let file = decode_wwlk(golden()).unwrap();
    let wmo = file.rows[0];
    let doodad = file.rows[2];
    let m2 = file.rows[3];
    assert_eq!(doodad.kind, 2);
    assert_eq!(
        (doodad.unique_id, doodad.file_id),
        (wmo.unique_id, wmo.file_id)
    );
    assert!((doodad.position_z - wmo.position_z).abs() < f32::EPSILON);
    assert!((doodad.bounds_max_z - 7.0).abs() < f32::EPSILON);
    assert!((doodad.extent_yd - 20.0).abs() < f32::EPSILON);
    assert_eq!((m2.kind, m2.group), (3, 0xFFFF));
    assert!(m2.bounds_max_z.is_nan());
    assert!(m2.extent_yd.is_nan());
    let keys: Vec<(u8, u32, u16)> = file
        .rows
        .iter()
        .map(|row| (row.kind, row.unique_id, row.group))
        .collect();
    assert!(keys.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(golden_json(golden()).contains("\"boundsMaxZ\": null"));
}

/// The fixture of G35.
struct G35 {
    /// The gather.
    tc: TileCollision,
    /// The probe of its bake.
    probe: AdtProbe,
    /// The settings.
    settings: NavSettings,
}

/// The pool under the terrain.
const POOL: Rect = (-60.0, -60.0, -50.0, -50.0);
/// The ADT lake.
const LAKE: Rect = (-120.0, -120.0, -110.0, -110.0);
/// The sloped deck.
const SLOPED_DECK: Rect = (-100.0, -60.0, -92.0, -52.0);

/// A sloped WMO deck, a WMO pool under the terrain and an ADT lake.
fn g35() -> G35 {
    let settings = testkit::settings(1);
    let mut scene = Scene::new();
    scene.floor_minus(GROUND_AREA, 0.0, &[LAKE]);
    scene.floor(LAKE, -3.0);
    scene.liquid(liquid_cell(
        LAKE,
        0.0,
        -3.0,
        LiquidClass::Water,
        false,
        adt_source(0, 0),
    ));
    scene.ramp_along_x(SLOPED_DECK, 2.0, 2.8);
    scene.floor(POOL, -8.0);
    let wmo_pool = LiquidSource::Wmo {
        placement: 0,
        group: 3,
        tile: 0,
    };
    scene.liquid(liquid_cell(
        POOL,
        -6.0,
        -8.0,
        LiquidClass::Water,
        false,
        wmo_pool,
    ));
    let mut tc = scene.collision(TILE);
    tc.placements.push(wmo_row(77));
    let end = tc.sources.len();
    tag_wmo(&mut tc, end - 4..end - 2, 0);
    tag_wmo(&mut tc, end - 2..end, 3);
    let probe = testkit::probe(&tc, &settings);
    G35 {
        tc,
        probe,
        settings,
    }
}

/// The height of the plane of a triangle at a point, wherever the point lies.
#[allow(clippy::many_single_char_names, reason = "barycentric algebra")]
fn plane_z(corners: &[[f32; 3]; 3], x: f64, y: f64) -> Option<f64> {
    let p = corners.map(|c| (f64::from(c[0]), f64::from(c[1]), f64::from(c[2])));
    let det = (p[1].0 - p[0].0) * (p[2].1 - p[0].1) - (p[1].1 - p[0].1) * (p[2].0 - p[0].0);
    if det.abs() < 1e-9 {
        return None;
    }
    let u = ((x - p[0].0) * (p[2].1 - p[0].1) - (y - p[0].1) * (p[2].0 - p[0].0)) / det;
    let v = ((y - p[0].1) * (p[1].0 - p[0].0) - (x - p[0].0) * (p[1].1 - p[0].1)) / det;
    Some(p[0].2 + u * (p[1].2 - p[0].2) + v * (p[2].2 - p[0].2))
}

/// The frame F `(x, y)` of a stored vertex.
fn vertex_xy(east: u16, south: u16) -> (f64, f64) {
    let corner = adt().corner();
    (
        corner.0 - f64::from(south) / 65_535.0 * TILE_YD,
        corner.1 - f64::from(east) / 65_535.0 * TILE_YD,
    )
}

#[test]
fn g35_surface_vertices_lie_on_their_sources_and_sources_are_cited() {
    let fixture = g35();
    let out = encode_wwlk(&input(
        &fixture.tc,
        Some(&fixture.probe),
        &[],
        &fixture.settings,
    ))
    .unwrap();
    assert_eq!(out.stats.surface_vertices_unsnapped, 0);
    assert_eq!(out.stats.surface_source_misses, 0);
    let file = decode_wwlk(&out.bytes).unwrap();
    assert!(!file.vertices.is_empty());
    let grid = TexelGrid::new(&fixture.tc, adt(), &fixture.settings).unwrap();
    for (east, south, z) in &file.vertices {
        let (x, y) = vertex_xy(*east, *south);
        let mut best = f64::MAX;
        for corners in fixture
            .tc
            .triangles
            .iter()
            .map(|t| t.map(|v| fixture.tc.vertices[v as usize]))
        {
            let near = corners
                .iter()
                .any(|c| (f64::from(c[0]) - x).abs() < 0.05 && (f64::from(c[1]) - y).abs() < 0.05);
            let contains = plane_height(&corners, x, y).is_some();
            if near || contains {
                if let Some(height) = plane_z(&corners, x, y) {
                    best = best.min((height - f64::from(*z)).abs());
                }
            }
        }
        for (_, height) in grid.liquids_under(x, y) {
            best = best.min((f64::from(height) - f64::from(*z)).abs());
        }
        assert!(
            best <= 0.001,
            "vertex {x} {y} {z} is {best} from its source"
        );
    }
    let mut pool = 0;
    let mut lake = 0;
    for (at, triangle) in file.indices.iter().enumerate() {
        let z = file.vertices[triangle[0] as usize].2;
        let source = file.sources[at];
        if z < -5.5 {
            let row = file.rows[source as usize];
            assert_eq!((row.kind, row.group, row.unique_id), (1, 3, 77));
            pool += 1;
        } else if (z + 3.0).abs() < 0.01 {
            assert_eq!(source, SOURCE_NONE);
            lake += 1;
        }
    }
    assert!(
        pool > 0 && lake > 0,
        "{pool} pool and {lake} lake triangles"
    );
}

#[test]
fn g35_a_triangle_without_its_source_is_a_miss_and_its_vertices_are_unsnapped() {
    let mut fixture = g35();
    let end = fixture.tc.triangles.len();
    fixture.tc.triangles.drain(end - 4..end - 2);
    fixture.tc.sources.drain(end - 4..end - 2);
    let out = encode_wwlk(&input(
        &fixture.tc,
        Some(&fixture.probe),
        &[],
        &fixture.settings,
    ))
    .unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    let misses = file.sources.iter().filter(|s| **s == SOURCE_MISS).count();
    assert!(misses > 0);
    assert_eq!(out.stats.surface_source_misses as usize, misses);
    assert!(out.stats.surface_vertices_unsnapped > 0);
    for (at, triangle) in file.indices.iter().enumerate() {
        if file.sources[at] == SOURCE_MISS {
            let z = file.vertices[triangle[0] as usize].2;
            assert!((1.5..3.5).contains(&z), "a miss at {z} is not on the deck");
        }
    }
}

#[test]
fn water_under_terrain_is_zero_on_the_river_and_counts_the_pool_under_the_terrain() {
    let settings = testkit::settings(1);
    let mut river = testkit::river_scene();
    river.placements.push(wmo_row(1));
    let end = river.sources.len();
    tag_wmo(&mut river, end - 6..end, 0);
    let probe = testkit::probe(&river, &settings);
    let out = encode_wwlk(&input(&river, Some(&probe), &[], &settings)).unwrap();
    assert_eq!(out.stats.water_under_terrain, 0);

    let fixture = g35();
    let out = encode_wwlk(&input(
        &fixture.tc,
        Some(&fixture.probe),
        &[],
        &fixture.settings,
    ))
    .unwrap();
    let expected = fixture
        .probe
        .detail_triangles()
        .iter()
        .filter(|triangle| {
            let [first, second, third] = triangle.v;
            let x = (first.x + second.x + third.x) / 3.0;
            let y = (first.y + second.y + third.y) / 3.0;
            let is_water = matches!(
                triangle.area,
                SurfaceArea::Fatigue | SurfaceArea::DeepWater | SurfaceArea::ShallowWater
            );
            is_water && (POOL.0..POOL.2).contains(&x) && (POOL.1..POOL.3).contains(&y)
        })
        .count();
    assert!(expected > 0);
    assert_eq!(out.stats.water_under_terrain as usize, expected);
}

#[test]
fn an_empty_adt_has_a_zero_wnav_prefix_no_surfaces_and_only_the_fallback_classes() {
    let settings = testkit::settings(1);
    let tc = testkit::tunnel_scene();
    let out = encode_wwlk(&input(&tc, None, &[], &settings)).unwrap();
    let header = read_wwlk_header(&out.bytes).unwrap();
    assert_eq!(header.wnav_sha8, [0u8; 8]);
    assert_eq!((header.vertex_count, header.triangle_count), (0, 0));
    assert!((header.z_min, header.z_max) == (0.0, 0.0));
    assert_eq!(out.stats.surface_triangles, 0);
    let classes = decode_wwlk_raster(&out.bytes).unwrap();
    for class in &classes {
        assert!([0, 16, 17, 18].contains(class), "class {class}");
    }
    assert!(classes.contains(&17));
    assert!(classes.contains(&18));
}

#[test]
fn the_wnav_prefix_is_the_first_eight_bytes_of_the_digest() {
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    let mut wanted = input(&tc, Some(&probe), &[], &settings);
    let mut digest = [0u8; 32];
    for (at, byte) in digest.iter_mut().enumerate() {
        *byte = u8::try_from(at).unwrap() + 1;
    }
    wanted.wnav_sha256 = Some(digest);
    let out = encode_wwlk(&wanted).unwrap();
    let header = read_wwlk_header(&out.bytes).unwrap();
    assert_eq!(header.wnav_sha8, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert_eq!((header.map_id, header.ax, header.ay), (MAP, 32, 32));
    assert_eq!((header.wx, header.wy), (3, 4));
    assert!((header.surface_bias_yd - 0.2).abs() < f32::EPSILON);
}

#[test]
fn two_encodes_are_byte_identical() {
    let settings = testkit::settings(1);
    let tc = testkit::lake_scene();
    let probe = testkit::probe(&tc, &settings);
    let first = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    let second = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    assert_eq!(first, second);
}

#[test]
fn both_link_end_heights_are_stored_one_surface_bias_below_the_raw_height() {
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    let links = [testkit::link(
        7,
        testkit::pt(-20.0, -30.0, 12.5),
        testkit::pt(-20.0, -90.0, 30.0),
    )];
    let out = encode_wwlk(&input(&tc, Some(&probe), &links, &settings)).unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    let bias = settings.surface_bias_yd();
    assert!(bias > 0.0);
    let link = file.links[0];
    assert!((link.a_z - (12.5 - bias)).abs() < 1e-4, "a_z {}", link.a_z);
    assert!((link.b_z - (30.0 - bias)).abs() < 1e-4, "b_z {}", link.b_z);
}

#[test]
fn only_the_links_whose_end_a_lies_in_the_adt_are_written() {
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    let inside = testkit::link(
        5,
        testkit::pt(-20.0, -30.0, 0.0),
        testkit::pt(-20.0, -90.0, 0.0),
    );
    let outside = testkit::link(
        6,
        testkit::pt(40.0, -30.0, 0.0),
        testkit::pt(-20.0, -90.0, 0.0),
    );
    let links = [inside, outside];
    let out = encode_wwlk(&input(&tc, Some(&probe), &links, &settings)).unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    assert_eq!(file.links.len(), 1);
    let link = file.links[0];
    assert_eq!(link.link_id, 5);
    assert!((link.a_south - 20.0).abs() < 1e-3 && (link.a_east - 30.0).abs() < 1e-3);
    assert!((link.b_east - 90.0).abs() < 1e-3);
    assert!(link.bidirectional);
}

#[test]
fn vertices_quantise_at_the_edges_and_a_vertex_outside_is_a_range_error() {
    assert_eq!(quantise(0.0), Some(0));
    assert_eq!(quantise(TILE_YD), Some(65_535));
    assert_eq!(quantise(-0.005), Some(0));
    assert_eq!(quantise(TILE_YD + 0.005), Some(65_535));
    assert_eq!(quantise(TILE_YD / 2.0), Some(32_768));
    assert_eq!(quantise(-0.02), None);
    assert_eq!(quantise(TILE_YD + 0.02), None);
    assert_eq!(quantise(f64::NAN), None);
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    // The same gather read as the ADT one tile further south puts every vertex outside the ADT.
    let mut shifted = input(&tc, Some(&probe), &[], &settings);
    shifted.adt = navmesh::AdtKey { ax: 32, ay: 33 };
    assert!(matches!(
        encode_wwlk(&shifted),
        Err(WalkError::Range { vertex: 0 })
    ));
}

#[test]
fn a_placement_outside_the_list_and_a_broken_gather_are_input_errors() {
    let settings = testkit::settings(1);
    let mut tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    let end = tc.sources.len();
    tag_wmo(&mut tc, end - 6..end, 0);
    assert!(matches!(
        encode_wwlk(&input(&tc, Some(&probe), &[], &settings)),
        Err(WalkError::Input(_))
    ));
    tc.placements.push(wmo_row(1));
    tc.placements[0].kind = PlacementKind::M2;
    assert!(matches!(
        encode_wwlk(&input(&tc, Some(&probe), &[], &settings)),
        Err(WalkError::Input(_))
    ));
    let mut broken = testkit::river_scene();
    broken.sources.pop();
    assert!(matches!(
        TexelGrid::new(&broken, adt(), &settings),
        Err(WalkError::Input(_))
    ));
    let mut bad = testkit::river_scene();
    bad.triangles[0][0] = 99_999;
    assert!(matches!(
        encode_wwlk(&input(&bad, None, &[], &settings)),
        Err(WalkError::Input(_))
    ));
    let invalid = NavSettings {
        subtiles_per_adt: 5,
        ..settings
    };
    let tc = testkit::river_scene();
    assert!(matches!(
        encode_wwlk(&input(&tc, None, &[], &invalid)),
        Err(WalkError::Input(_))
    ));
}

#[test]
fn a_texel_outside_the_raster_has_no_reference_and_no_class() {
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let grid = TexelGrid::new(&tc, adt(), &settings).unwrap();
    let ((x, y), reference) = grid.reference(512, 0);
    assert!(x.is_nan() && y.is_nan() && reference.is_none());
    assert_eq!(grid.fallback_class(0, 600), 0);
    let ((_, _), over_ground) = grid.reference(100, 100);
    assert!(over_ground.is_some_and(|height| height.abs() < 3.5));
}

#[test]
fn runs_split_at_65535_and_may_cross_rows() {
    let mut classes = vec![8u8; 65_535];
    classes.extend(vec![3u8; 65_536]);
    classes.extend(vec![0u8; 262_144 - 65_535 - 65_536]);
    let runs = encode_runs(&classes);
    let records: Vec<(u16, u8)> = runs
        .chunks_exact(4)
        .map(|r| (u16::from_le_bytes([r[0], r[1]]), r[2]))
        .collect();
    assert_eq!(records[0], (65_535, 8));
    assert_eq!(records[1], (65_535, 3));
    assert_eq!(records[2], (1, 3));
    assert_eq!(records[3].1, 0);
    assert!(runs.chunks_exact(4).all(|r| r[3] == 0));
    assert_eq!(decode_runs(&runs).unwrap(), classes);

    let mut crossing = vec![1u8; 262_144];
    crossing[300..900].fill(5);
    let runs = encode_runs(&crossing);
    assert_eq!(runs.len(), 24);
    let records: Vec<(u16, u8)> = runs
        .chunks_exact(4)
        .map(|r| (u16::from_le_bytes([r[0], r[1]]), r[2]))
        .collect();
    assert_eq!(records[0], (300, 1));
    assert_eq!(records[1], (600, 5));
    assert_eq!(decode_runs(&runs).unwrap(), crossing);
}

/// A file with the given raster section after a valid header.
fn file_with_raster(section: &[u8]) -> Vec<u8> {
    let header = read_wwlk_header(golden()).unwrap();
    let mut changed = header;
    changed.raster_bytes = u32::try_from(section.len()).unwrap();
    changed.vertex_count = 0;
    changed.triangle_count = 0;
    changed.link_count = 0;
    changed.source_row_count = 0;
    let mut bytes = write_header(&changed);
    bytes.extend_from_slice(section);
    bytes
}

#[test]
fn a_hand_made_file_decodes_and_a_bad_raster_section_is_refused() {
    let classes = vec![17u8; 262_144];
    let good = file_with_raster(&encode_runs(&classes));
    assert_eq!(decode_wwlk_raster(&good).unwrap(), classes);
    let short = file_with_raster(&[0xFF, 0xFF, 8, 0]);
    assert!(matches!(
        decode_wwlk_raster(&short),
        Err(WalkError::BadLayout(_))
    ));
    let over = file_with_raster(&[
        0xFF, 0xFF, 8, 0, 0xFF, 0xFF, 8, 0, 0xFF, 0xFF, 8, 0, 0xFF, 0xFF, 8, 0, 3, 0, 8, 0,
    ]);
    assert!(matches!(
        decode_wwlk_raster(&over),
        Err(WalkError::BadLayout(_))
    ));
    let ragged = file_with_raster(&[1, 0, 8]);
    assert!(matches!(
        decode_wwlk_raster(&ragged),
        Err(WalkError::BadLayout(_))
    ));
}

#[test]
fn the_decoder_rejects_bad_magic() {
    let mut bytes = golden().clone();
    bytes[0] = b'X';
    assert_eq!(decode_wwlk_raster(&bytes), Err(WalkError::BadMagic));
    assert_eq!(read_wwlk_header(&bytes), Err(WalkError::BadMagic));
}

#[test]
fn the_decoder_rejects_version_two() {
    let mut bytes = golden().clone();
    bytes[4] = 2;
    assert_eq!(
        decode_wwlk_raster(&bytes),
        Err(WalkError::UnsupportedVersion(2))
    );
}

#[test]
fn the_decoder_rejects_a_truncated_header_and_a_truncated_section() {
    assert_eq!(read_wwlk_header(&golden()[..63]), Err(WalkError::Truncated));
    assert_eq!(read_wwlk_header(&[]), Err(WalkError::Truncated));
    assert_eq!(
        decode_wwlk_raster(&golden()[..100]),
        Err(WalkError::Truncated)
    );
    assert_eq!(
        decode_wwlk(&golden()[..golden().len() - 1]),
        Err(WalkError::Truncated)
    );
}

#[test]
fn the_decoder_rejects_a_reserved_class() {
    let mut bytes = golden().clone();
    bytes[66] = 9;
    assert!(matches!(
        decode_wwlk_raster(&bytes),
        Err(WalkError::BadLayout(_))
    ));
    bytes[66] = 19;
    assert!(matches!(
        decode_wwlk_raster(&bytes),
        Err(WalkError::BadLayout(_))
    ));
}

#[test]
fn the_decoder_rejects_a_zero_length_run() {
    let mut bytes = golden().clone();
    bytes[64] = 0;
    bytes[65] = 0;
    assert_eq!(
        decode_wwlk_raster(&bytes),
        Err(WalkError::BadLayout("a raster run has length zero"))
    );
}

#[test]
fn the_decoder_rejects_run_lengths_that_do_not_sum_to_the_raster() {
    let mut bytes = golden().clone();
    bytes[64] = bytes[64].wrapping_sub(1);
    assert_eq!(
        decode_wwlk_raster(&bytes),
        Err(WalkError::BadLayout(
            "the raster runs do not fill the raster"
        ))
    );
}

#[test]
fn the_decoder_rejects_a_bad_header_size_raster_side_and_flags() {
    for (at, value) in [(6usize, 65u8), (18, 1), (60, 1)] {
        let mut bytes = golden().clone();
        bytes[at] = value;
        assert!(
            matches!(read_wwlk_header(&bytes), Err(WalkError::BadLayout(_))),
            "byte {at}"
        );
    }
}

#[test]
fn the_decoder_rejects_bytes_after_the_last_section() {
    let mut bytes = golden().clone();
    bytes.extend_from_slice(&[0, 0, 0, 0]);
    assert!(matches!(decode_wwlk(&bytes), Err(WalkError::BadLayout(_))));
}

#[test]
fn the_decoder_never_panics_on_damaged_files() {
    let base = golden();
    let mut state = 0x2545_F491_4F6C_DD1Du64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    for round in 0..400 {
        let mut bytes = base.clone();
        let edits = 1 + next() % 4;
        for _ in 0..edits {
            let at = usize::try_from(next() % bytes.len() as u64).unwrap();
            bytes[at] = u8::try_from(next() % 256).unwrap();
        }
        if round % 3 == 0 {
            let keep = usize::try_from(next() % bytes.len() as u64).unwrap();
            bytes.truncate(keep);
        }
        let _ = decode_wwlk(&bytes);
        let _ = decode_wwlk_raster(&bytes);
        let _ = read_wwlk_header(&bytes);
    }
}

#[test]
fn the_golden_file_decodes_and_its_counts_match_the_sections() {
    let file = decode_wwlk(golden()).unwrap();
    let total: usize = file.runs.iter().map(|run| usize::from(run.0)).sum();
    assert_eq!(total, 262_144);
    assert_eq!(file.indices.len(), file.areas.len());
    assert_eq!(file.indices.len(), file.sources.len());
    assert_eq!(
        u32::try_from(file.vertices.len()).unwrap(),
        file.header.vertex_count
    );
    assert_eq!(file.header.header_size, 64);
    assert!(file.header.z_min <= file.header.z_max);
    for source in &file.sources {
        let is_known = *source == SOURCE_NONE
            || *source == SOURCE_MISS
            || (*source as usize) < file.rows.len();
        assert!(is_known);
    }
}

#[test]
fn a_link_end_on_the_north_or_west_edge_belongs_to_the_neighbour() {
    let settings = testkit::settings(1);
    let tc = testkit::river_scene();
    let probe = testkit::probe(&tc, &settings);
    let tile = crate::collision::narrow_f32(TILE_YD);
    let target = testkit::pt(-20.0, -90.0, 0.0);
    let links = [
        testkit::link(1, testkit::pt(0.0, -30.0, 0.0), target),
        testkit::link(2, testkit::pt(-20.0, 0.0, 0.0), target),
        testkit::link(3, testkit::pt(-tile, -30.0, 0.0), target),
        testkit::link(4, testkit::pt(-20.0, -tile, 0.0), target),
    ];
    let out = encode_wwlk(&input(&tc, Some(&probe), &links, &settings)).unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    let ids: Vec<u32> = file.links.iter().map(|link| link.link_id).collect();
    assert_eq!(ids, vec![3, 4]);
}

#[test]
fn a_surface_over_the_whole_adt_encodes_with_vertices_near_every_edge() {
    let settings = testkit::settings(1);
    let mut scene = Scene::new();
    let edge = crate::collision::narrow_f32(TILE_YD);
    scene.floor((-edge, -edge, 0.0, 0.0), 0.0);
    // A floor under the terrain is not in the raster, so its triangles reach the surfaces mesh.
    scene.floor((-edge, -edge, 0.0, 0.0), -14.0);
    let tc = scene.collision(TILE);
    let probe = testkit::probe(&tc, &settings);
    let out = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    let least = |pick: fn(&(u16, u16, f32)) -> u16| file.vertices.iter().map(pick).min();
    let most = |pick: fn(&(u16, u16, f32)) -> u16| file.vertices.iter().map(pick).max();
    assert!(!file.vertices.is_empty());
    // The agent radius keeps the walkable surface a few yards inside the ADT edge: close to, never past, the ends.
    assert!(least(|v| v.0).unwrap() < 200 && least(|v| v.1).unwrap() < 200);
    assert!(most(|v| v.0).unwrap() > 65_335 && most(|v| v.1).unwrap() > 65_335);
}

#[test]
fn the_liquid_triangles_split_on_the_zero_two_diagonal_and_set_the_texel_reference() {
    use crate::navsource::{InputSource, liquid_triangles};
    use testkit::lake_cells::{CHANNEL, LAKE, WADE};
    let settings = testkit::settings(1);
    let tc = testkit::lake_scene();
    let triangles = liquid_triangles(&tc, &settings).unwrap();
    // Only the lake, the channel and the wade cell have a surface: two triangles each.
    assert_eq!(triangles.len(), 6);
    for cell in [LAKE, CHANNEL, WADE] {
        let mine: Vec<_> = triangles
            .iter()
            .filter(|t| t.source == InputSource::Liquid(u32::try_from(cell).unwrap()))
            .collect();
        assert_eq!(mine.len(), 2, "cell {cell}");
        let outline = tc.liquids[cell].outline;
        let corners = |t: &crate::navsource::InputTriangle| t.v.map(|p| [p.x, p.y]);
        for (triangle, third) in mine.iter().zip([outline[1], outline[3]]) {
            let found = corners(triangle);
            for expected in [outline[0], outline[2], third] {
                assert!(found.contains(&expected), "cell {cell}: {found:?}");
            }
        }
    }
    // A texel over the lake takes the surface height, not the floor.
    let grid = TexelGrid::new(&tc, adt(), &settings).unwrap();
    let ((x, y), reference) = grid.reference(116, 93);
    assert!((-122.0..=-105.0).contains(&x) && (-100.0..=-83.0).contains(&y));
    assert!(
        reference.is_some_and(|height| height.abs() < 1e-3),
        "{reference:?}"
    );
}

#[test]
fn surface_vertices_are_stored_once_in_first_use_order() {
    let settings = testkit::settings(1);
    let tc = testkit::lake_scene();
    let probe = testkit::probe(&tc, &settings);
    let out = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    let file = decode_wwlk(&out.bytes).unwrap();
    let mut keys: Vec<(u16, u16, u32)> = file
        .vertices
        .iter()
        .map(|v| (v.0, v.1, v.2.to_bits()))
        .collect();
    let stored = keys.len();
    keys.sort_unstable();
    keys.dedup();
    assert_eq!(keys.len(), stored, "a vertex is stored twice");
    // Triangles share corners, so there are fewer vertices than index slots.
    assert!(stored < file.indices.len() * 3);
    let mut next = 0u32;
    for index in file.indices.iter().flatten() {
        assert!(*index <= next, "vertex {index} used before vertex {next}");
        if *index == next {
            next += 1;
        }
    }
    assert_eq!(next as usize, stored);
}

#[test]
fn a_texel_with_no_terrain_and_no_liquid_has_a_fallback_class_and_its_triangles_stay_in_the_mesh() {
    let settings = testkit::settings(1);
    let mut tc = testkit::tunnel_scene();
    tc.placements.push(wmo_row(1));
    let end = tc.sources.len();
    tag_wmo(&mut tc, end - 4..end, 0);
    let probe = testkit::probe(&tc, &settings);
    let out = encode_wwlk(&input(&tc, Some(&probe), &[], &settings)).unwrap();
    let classes = decode_wwlk_raster(&out.bytes).unwrap();
    let grid = TexelGrid::new(&tc, adt(), &settings).unwrap();
    // North of the ground, outside the hole cells: no terrain, no hole bit.
    let ((_, _), void_reference) = grid.reference(100, 300);
    let ((_, _), hole_reference) = grid.reference(0, 0);
    assert!(void_reference.is_none() && hole_reference.is_none());
    assert_eq!(classes[100 * 512 + 300], 0);
    assert_eq!(classes[0], 17);
    // The tunnel lies under the hole: its texels have no reference and its triangles are in the surfaces mesh.
    let file = decode_wwlk(&out.bytes).unwrap();
    let corner = adt().corner();
    let has_no_reference = |cx: f64, cy: f64| {
        let at = texel_index(corner, cx, cy);
        let row = u16::try_from(at / 512).unwrap();
        let col = u16::try_from(at % 512).unwrap();
        let ((_, _), reference) = grid.reference(row, col);
        reference.is_none()
    };
    // Every probe triangle over a texel with no reference is outside the raster, so each one is stored.
    let expected = probe
        .detail_triangles()
        .iter()
        .filter(|triangle| {
            let [a, b, c] = triangle.v;
            let cx = (f64::from(a.x) + f64::from(b.x) + f64::from(c.x)) / 3.0;
            let cy = (f64::from(a.y) + f64::from(b.y) + f64::from(c.y)) / 3.0;
            has_no_reference(cx, cy)
        })
        .count();
    let mut without_reference = 0;
    for triangle in &file.indices {
        let points: Vec<(f64, f64)> = triangle
            .iter()
            .map(|v| {
                let (east, south, _) = file.vertices[*v as usize];
                vertex_xy(east, south)
            })
            .collect();
        let cx = points.iter().map(|p| p.0).sum::<f64>() / 3.0;
        let cy = points.iter().map(|p| p.1).sum::<f64>() / 3.0;
        if has_no_reference(cx, cy) {
            without_reference += 1;
        }
    }
    assert!(expected > 0);
    assert_eq!(without_reference, expected);
}
