//! Compile-time check that the public items are usable without naming the navigation library.

use navmesh::area::AREAS;
use navmesh::{
    ADT_BAKE_MAX_MS, ADT_BAKE_MEDIAN_MS, AdtBake, AdtKey, AdtStats, AreaRow, AreaSet,
    BAKE_CODE_VERSION, BakeBox, BakedLink, DefaultCost, HALF_MAP_YD, ISLANDS_RESERVE_MIB,
    InputHashParts, JOB_PEAK_BYTES, LinkRecord, MERGED_AREAS, NavError, NavSettings, PAINT_ORDER,
    PRODUCT_AGENT, RESIDENT_BYTES_PER_FILE_BYTE, SUBTILE_LIBRARY_BYTES, SettingsRule, SubtileBlob,
    SubtileKey, SubtileStats, SurfaceArea, TILE_YD, WNAV_MAX_BYTES, WNAV_P95_BYTES, WNAV_VERSION,
    WWLK_P95_BYTES, WnavHeader, WorldPoint, encode_wnav, fnv1a64, hex, hex16, input_hash,
    read_wnav_header, sha256, south_east,
};

#[test]
fn every_public_item_is_usable_from_outside() {
    let adt = AdtKey::new(1, 2).unwrap();
    let raw = AdtKey { ax: 1, ay: 2 };
    assert_eq!((raw.ax, raw.ay), (1, 2));
    let set = AreaSet(1);
    assert_eq!(set.0, 1);
    let key = SubtileKey { adt, sc: 0, sr: 0 };
    let _: BakeBox = key.bounds(4).unwrap();
    let _: (i32, i32) = key.detour_tile(4).unwrap();
    let _ = SubtileKey::from_detour_tile(0, 0, 4).unwrap();
    let _: (f64, f64) = south_east(adt, 0.0, 0.0);
    let _: (f64, f64) = adt.corner();
    let _: BakeBox = adt.bounds();
    let _ = AdtKey::containing(0.0, 0.0).unwrap();
    let _ = WorldPoint {
        x: 0.0,
        y: 0.0,
        z: 0.0,
    };
    let extents = [TILE_YD, HALF_MAP_YD];
    assert!(extents.iter().all(|e| *e > 0.0));

    let _: &[AreaRow; 8] = &AREAS;
    let _ = DefaultCost::Fixed(1.0);
    let _ = (PAINT_ORDER, MERGED_AREAS);
    let area = SurfaceArea::from_id(8).unwrap();
    assert!(AreaSet::default().with(area).contains(area));

    let settings = NavSettings::product(4).unwrap();
    let _: Result<(), NavError> = settings.validate();
    let _ = SettingsRule::Border;
    let _: f64 = settings.cell_size_yd();
    let _: f32 = settings.surface_bias_yd();
    let _: Vec<u8> = settings.canonical_bytes();
    let _: u16 = area.flag();
    let errors = [
        NavError::InvalidArgument("x"),
        NavError::UnknownArea(0),
        NavError::InvalidSettings(vec![SettingsRule::Border]),
        NavError::BadMagic,
        NavError::UnsupportedVersion(2),
        NavError::Truncated,
        NavError::BadLayout("x"),
    ];
    for error in &errors {
        match error {
            NavError::InvalidArgument(_)
            | NavError::UnknownArea(_)
            | NavError::InvalidSettings(_)
            | NavError::BadMagic
            | NavError::UnsupportedVersion(_)
            | NavError::Truncated
            | NavError::BadLayout(_) => {}
        }
    }
    let _ = PRODUCT_AGENT;
    let _ = NavSettings::product_with_hash(settings.settings_hash());

    let _ = hex16(&sha256(b""));
    let _ = (hex(&[]), fnv1a64(b""));
    let links = [LinkRecord {
        link_id: 0,
        geometry_hash: String::new(),
    }];
    let parts = InputHashParts {
        wnav_version: 1,
        wwlk_version: 1,
        settings_hash: 0,
        bake_code_version: BAKE_CODE_VERSION,
        collision_rules_version: 1,
        input_files: &[],
        links: &links,
    };
    let _ = input_hash(&parts);

    let sizes = [
        WNAV_P95_BYTES,
        WNAV_MAX_BYTES,
        WWLK_P95_BYTES,
        JOB_PEAK_BYTES,
        SUBTILE_LIBRARY_BYTES,
    ];
    assert!(sizes.iter().all(|s| *s > 0));
    let times = [ADT_BAKE_MEDIAN_MS, ADT_BAKE_MAX_MS, ISLANDS_RESERVE_MIB];
    assert!(times.iter().all(|t| *t > 0));
    let factor = RESIDENT_BYTES_PER_FILE_BYTE;
    assert!(factor > 1.0);
}

#[test]
fn public_fields_are_readable_from_outside() {
    let bounds = AdtKey::new(1, 2).unwrap().bounds();
    let _ = (bounds.min_x, bounds.min_y, bounds.max_x, bounds.max_y);

    let row = &AREAS[0];
    let _ = (
        row.area,
        row.name,
        row.flag,
        row.default_cost,
        row.default_excluded,
        row.producer,
    );

    let settings = NavSettings::product(4).unwrap();
    let _ = (
        settings.cells_per_adt,
        settings.subtiles_per_adt,
        settings.cell_height_yd,
        settings.agent_radius_cells,
        settings.agent_height_cells,
        settings.climb_cells,
        settings.max_slope_deg,
        settings.steep_from_deg,
        settings.max_edge_len_cells,
        settings.max_simplification_error,
        settings.min_region_area_cells,
        settings.merge_region_area_cells,
        settings.max_verts_per_poly,
        settings.detail_sample_dist_cells,
        settings.detail_sample_max_error_yd,
        settings.surface_min_depth_yd,
        settings.deep_from_depth_yd,
        settings.indoor_bits,
    );
}

/// The 100 bytes of a Detour tile header with no polygons at tile `(x, y)`.
fn empty_tile(x: i32, y: i32) -> Vec<u8> {
    let mut out = Vec::new();
    for value in [0x444e_4156, 7, x, y] {
        out.extend_from_slice(&i32::to_le_bytes(value));
    }
    out.resize(100, 0);
    out
}

#[test]
fn bake_result_types_and_the_wnav_surface_are_usable_from_outside() {
    let adt = AdtKey::new(10, 20).unwrap();
    let (tx, tz) = SubtileKey { adt, sc: 0, sr: 0 }.detour_tile(4).unwrap();
    let stats = SubtileStats {
        verts: 1,
        detail_tris: 2,
        polys_by_area: [0; 9],
        cap_ratio: 0.5,
        bake_ms: 3,
        degenerate_dropped: 4,
        partial_contours: 5,
    };
    // Built only to prove every field of `SubtileBlob` is public.
    let _blob = SubtileBlob {
        sc: 0,
        sr: 0,
        z_min: 0.0,
        z_max: 1.0,
        polys: 0,
        dnav: empty_tile(tx, tz),
        indoor: None,
        stats,
    };
    let link = BakedLink {
        link_id: 1,
        sc: 0,
        sr: 0,
    };
    let adt_stats = AdtStats {
        polys: 0,
        polys_by_area: [0; 9],
        max_cap_ratio: 0.5,
        bake_ms: 6,
    };
    let bake = AdtBake {
        map_id: 0,
        adt,
        k: 4,
        subtiles: Vec::new(),
        links: vec![link],
        stats: adt_stats,
    };

    let bytes = encode_wnav(&bake, &NavSettings::product(4).unwrap(), [3; 16]).unwrap();
    let header: WnavHeader = read_wnav_header(&bytes).unwrap();
    assert_eq!(WNAV_VERSION, 1);
    assert_eq!(
        (header.map_id, header.adt, header.k, header.subtiles),
        (0, adt, 4, 0)
    );
    assert_eq!(
        (header.links, header.polys, header.has_indoor),
        (1, 0, false)
    );
    assert_eq!(header.input_hash, [3; 16]);
    assert_eq!(
        header.settings_hash,
        NavSettings::product(4).unwrap().settings_hash()
    );
}
