//! Tests of the `navmesh-check` stage: pure report builder, end-to-end probes (lift, wall, door, lava, lake,
//! out-of-ADT), overlay sampling (100% match, byte-patched mismatch, `wnav_sha8` mismatch exit 1), aggregated usage
//! errors (exit 2), read-only tiles-dir guarantee, and parser adversarial inputs.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use bakers::collision::{TileCollision, gather_tile};
use navmesh::NavSettings;
use routedata::curated::{Elevator, EndsSource, Estimated, Names};
use serde_json::Value;
use wowread::world_frame::AdtCoord;

use super::{
    CollisionProvider, LinkMismatch, OverlayReport, ProbeMetrics, ProbeStatus, SnapPointResult,
    SnapPointsReport, build_check_report, build_probe_report, parse_probes, report_to_json_bytes,
    run_check, tile_request_of,
};
use crate::error::CliError;
use crate::stages::navmesh::testkit::{Capture, FLOOR_Z, MAP_ID, Scene, TempDir};
use crate::stages::navmesh::{bake_map, links_of};

/// Synthetic [`CollisionProvider`] backed by one [`Scene`].
struct SceneProvider<'a> {
    /// The synthetic scene.
    scene: &'a Scene,
}

impl CollisionProvider for SceneProvider<'_> {
    fn gather(
        &mut self,
        map_id: u32,
        adt: AdtCoord,
        settings: &NavSettings,
    ) -> Result<TileCollision, CliError> {
        let request = tile_request_of(map_id, adt, settings);
        gather_tile(
            &self.scene.inputs,
            &self.scene.index,
            &request,
            &self.scene.gather,
        )
        .map_err(|error| CliError::Navmesh(format!("test gather failed: {error}")))
    }
}

/// Builds the synthetic lift elevator (link id 1) connecting the ground to the elevated platform of
/// [`Scene::for_navmesh_check`].
fn fixture_elevator() -> Elevator {
    Elevator {
        link_id: 1,
        key: "fixture-lift".to_owned(),
        names: Names {
            en: "Fixture Lift".to_owned(),
            es: "Ascensor de prueba".to_owned(),
        },
        map_id: MAP_ID,
        bottom: [-316.0, -298.0, f64::from(FLOOR_Z)],
        top: [-316.0, -301.5, f64::from(FLOOR_Z) + 2.0],
        radius_yd: 1.5,
        bidirectional: true,
        ride_s: Estimated {
            value: 3.0,
            is_estimated: true,
        },
        wait_s: Estimated {
            value: 2.0,
            is_estimated: true,
        },
        ends_source: EndsSource::Estimate,
    }
}

/// Bakes [`Scene::for_navmesh_check`] on ADT `(32, 32)` with lift link 1 and returns `(scene, elevators)`.
fn baked_fixture() -> (Scene, Vec<Elevator>) {
    let tile = AdtCoord { x: 32, y: 32 };
    let elevators = vec![fixture_elevator()];
    let mut scene = Scene::for_navmesh_check(tile);
    scene.links = links_of(MAP_ID, &elevators);
    let outcome = bake_map(&scene.ctx()).expect("fixture bake succeeds");
    assert_eq!(outcome.baked, 1);
    assert_eq!(outcome.failed, 0);
    (scene, elevators)
}

/// Snapshots every file path (relative to `root`) and its exact bytes under `root`.
fn snapshot_dir(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(base: &Path, current: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        let Ok(entries) = fs::read_dir(current) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out);
            } else if path.is_file() {
                let rel = path.strip_prefix(base).expect("inside base").to_path_buf();
                let bytes = fs::read(&path).expect("readable file");
                out.insert(rel, bytes);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

/// Writes `contents` into a probes JSON file inside a fresh temp directory and returns `(dir, path)`.
fn write_probes_file(contents: &str) -> (TempDir, PathBuf) {
    let dir = TempDir::new();
    let path = dir.path().join("probes.json");
    fs::write(&path, contents).expect("write probes file");
    (dir, path)
}

/// Helper returning passing [`ProbeMetrics`] for pure report-builder tests.
fn clean_metrics(name: &str) -> ProbeMetrics {
    ProbeMetrics {
        name: name.to_owned(),
        map_id: MAP_ID,
        status: ProbeStatus::Complete,
        wall_hit_triangles: Vec::new(),
        cliff_drops: Vec::new(),
        steep_segments: 0,
        links_used: vec![1],
        expect_link_ids: vec![1],
        length_yd: 25.0,
        destructible: Vec::new(),
        is_door: false,
    }
}

#[test]
fn report_builder_pass_and_fail_conditions() {
    let ok = build_probe_report(clean_metrics("ok"));
    assert!(ok.pass);
    assert_eq!(ok.wall_hits, 0);
    assert!(ok.expect_link_ids_missing.is_empty());

    let mut with_wall = clean_metrics("wall");
    with_wall.wall_hit_triangles = vec![[0, 42]];
    let wall_rep = build_probe_report(with_wall);
    assert!(!wall_rep.pass);
    assert_eq!(wall_rep.wall_hits, 1);

    let mut with_cliff = clean_metrics("cliff");
    with_cliff.cliff_drops = vec![7];
    assert!(!build_probe_report(with_cliff).pass);

    let mut with_steep = clean_metrics("steep");
    with_steep.steep_segments = 1;
    assert!(!build_probe_report(with_steep).pass);

    let mut missing_link = clean_metrics("missing-link");
    missing_link.expect_link_ids = vec![1, 99];
    let missing_rep = build_probe_report(missing_link);
    assert!(!missing_rep.pass);
    assert_eq!(missing_rep.expect_link_ids_missing, vec![99]);

    let empty_snaps = SnapPointsReport {
        total: 1,
        in_adt: 1,
        snapped: 1,
        misses: Vec::new(),
        points: vec![SnapPointResult {
            name: "s1".to_owned(),
            map_id: MAP_ID,
            in_adt: true,
            snapped: true,
            area: Some("ground"),
            moved_yd: Some(0.1),
        }],
    };
    let ok_overlay = OverlayReport {
        samples: 200,
        equal: 199,
        ratio: 0.995,
        mismatches: Vec::new(),
    };
    let passing = build_check_report(
        vec![ok.clone()],
        Vec::new(),
        empty_snaps.clone(),
        ok_overlay.clone(),
        Vec::new(),
    );
    assert!(passing.pass);

    // One failing probe fails top-level pass.
    let failing_probe = build_check_report(
        vec![ok.clone(), wall_rep],
        Vec::new(),
        empty_snaps.clone(),
        ok_overlay.clone(),
        Vec::new(),
    );
    assert!(!failing_probe.pass);

    // Overlay below 99.5% fails top-level pass.
    let bad_overlay = OverlayReport {
        samples: 200,
        equal: 198,
        ratio: 0.99,
        mismatches: Vec::new(),
    };
    let failing_overlay = build_check_report(
        vec![ok.clone()],
        Vec::new(),
        empty_snaps,
        bad_overlay,
        Vec::new(),
    );
    assert!(!failing_overlay.pass);

    // A snap miss fails top-level pass.
    let bad_snaps = SnapPointsReport {
        total: 1,
        in_adt: 1,
        snapped: 0,
        misses: vec!["s1".to_owned()],
        points: Vec::new(),
    };
    let failing_snap = build_check_report(vec![ok], Vec::new(), bad_snaps, ok_overlay, Vec::new());
    assert!(!failing_snap.pass);
}

#[allow(
    clippy::too_many_lines,
    reason = "one end-to-end run over the baked fixture checking probes, doors, snaps, logs and read-only tiles dir"
)]
#[test]
fn end_to_end_probes_door_snaps_and_read_only_tiles_dir() {
    let (scene, elevators) = baked_fixture();
    let before = snapshot_dir(scene.dir.path());

    let probes_json = format!(
        r#"{{
  "version": 1,
  "probes": [
    {{
      "name": "lift-up",
      "mapId": {MAP_ID},
      "from": [-316.0, -285.0, {ground}],
      "to": [-316.0, -316.0, {top}],
      "profile": "default",
      "expectLinkIds": [1]
    }},
    {{
      "name": "around-wall",
      "mapId": {MAP_ID},
      "from": [-225.0, -220.0, null],
      "to": [-190.0, -220.0, null],
      "profile": "default",
      "expectLinkIds": []
    }},
    {{
      "name": "into-lava",
      "mapId": {MAP_ID},
      "from": [-225.0, -220.0, null],
      "to": [-466.67, -466.67, null],
      "profile": "default",
      "expectLinkIds": []
    }}
  ],
  "doorProbes": [
    {{
      "name": "door-gap",
      "mapId": {MAP_ID},
      "from": [-172.0, -210.0, {ground}],
      "to": [-166.0, -210.0, {ground}]
    }}
  ],
  "snapPoints": [
    {{ "name": "on-lava", "mapId": {MAP_ID}, "x": -466.67, "y": -466.67 }},
    {{ "name": "on-lake", "mapId": {MAP_ID}, "x": -16.67, "y": -16.67 }},
    {{ "name": "outside-adt", "mapId": {MAP_ID}, "x": 500.0, "y": 500.0 }}
  ]
}}"#,
        ground = FLOOR_Z,
        top = FLOOR_Z + 2.0
    );
    let (_tmp, probes_path) = write_probes_file(&probes_json);

    let mut provider = SceneProvider { scene: &scene };
    let (result, events) =
        Capture::run(|| run_check(scene.dir.path(), &probes_path, 0, &elevators, &mut provider));
    let report = result.expect("navmesh-check succeeds");

    // Tiles directory must remain byte-for-byte unchanged (AC3).
    let after = snapshot_dir(scene.dir.path());
    assert_eq!(before, after);

    // Lift probe: complete, uses link 1, zero wall hits, zero cliff drops, passes.
    let lift = &report.probes[0];
    assert_eq!(lift.name, "lift-up");
    assert_eq!(lift.status, ProbeStatus::Complete);
    assert_eq!(lift.links_used, vec![1]);
    assert_eq!(lift.wall_hits, 0);
    assert!(lift.cliff_drops.is_empty());
    assert_eq!(lift.steep_segments, 0);
    assert!(lift.pass, "lift probe failed: {lift:?}");

    // Wall probe: routed around wall with zero wall hits, passes.
    let wall = &report.probes[1];
    assert_eq!(wall.name, "around-wall");
    assert_eq!(wall.status, ProbeStatus::Complete);
    assert_eq!(wall.wall_hits, 0);
    assert!(wall.pass, "wall probe failed: {wall:?}");

    // Lava destination probe: no_snap_to, fails.
    let lava = &report.probes[2];
    assert_eq!(lava.name, "into-lava");
    assert_eq!(lava.status, ProbeStatus::NoSnapTo);
    assert!(!lava.pass);

    // Door probe: through the gap, complete and passes.
    let door = &report.door_probes[0];
    assert_eq!(door.name, "door-gap");
    assert_eq!(door.status, ProbeStatus::Complete);
    assert!(door.pass, "door probe failed: {door:?}");

    // Snap points: lava -> hazard (not snapped), lake -> deep_water (snapped), outside -> !inAdt.
    assert_eq!(report.snap_points.total, 3);
    assert_eq!(report.snap_points.in_adt, 2);
    assert_eq!(report.snap_points.snapped, 1);
    let pt_lava = &report.snap_points.points[0];
    assert!(pt_lava.in_adt);
    assert!(!pt_lava.snapped);
    assert_eq!(pt_lava.area, Some("hazard"));
    let pt_lake = &report.snap_points.points[1];
    assert!(pt_lake.in_adt);
    assert!(pt_lake.snapped);
    assert_eq!(pt_lake.area, Some("deep_water"));
    let pt_outside = &report.snap_points.points[2];
    assert!(!pt_outside.in_adt);
    assert!(!pt_outside.snapped);
    assert_eq!(pt_outside.area, None);

    // Top-level pass is false because into-lava and two snap points failed.
    assert!(!report.pass);

    // Verify JSON output structure parses cleanly and contains required keys.
    let json_bytes = report_to_json_bytes(&report);
    let parsed: Value = serde_json::from_slice(&json_bytes).expect("valid report JSON");
    assert_eq!(parsed["probes"][0]["status"], "complete");
    assert_eq!(parsed["probes"][0]["linksUsed"][0], 1);
    assert_eq!(parsed["probes"][2]["status"], "no_snap_to");
    assert_eq!(parsed["snapPoints"]["points"][0]["area"], "hazard");
    assert_eq!(parsed["snapPoints"]["points"][1]["area"], "deep_water");
    assert_eq!(parsed["links"]["mismatched"].as_array().unwrap().len(), 0);

    // Verify structured tracing events.
    assert!(events.iter().any(|e| e.event == "navmesh.check.start"));
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event == "navmesh.check.probe")
            .count(),
        3
    );
    assert!(events.iter().any(|e| e.event == "navmesh.check.end"));
}

#[test]
fn overlay_matches_100_percent_detects_patched_run_and_exits_1_on_wnav_sha_mismatch() {
    let (scene, elevators) = baked_fixture();
    let probes_json = format!(
        r#"{{
  "version": 1,
  "probes": [],
  "doorProbes": [],
  "snapPoints": [
    {{ "name": "ok-ground", "mapId": {MAP_ID}, "x": -100.0, "y": -100.0 }}
  ]
}}"#
    );
    let (_tmp, probes_path) = write_probes_file(&probes_json);

    // 1. Live WWLK matches 100% of samples.
    let mut provider = SceneProvider { scene: &scene };
    let (result, _) = Capture::run(|| {
        run_check(
            scene.dir.path(),
            &probes_path,
            200,
            &elevators,
            &mut provider,
        )
    });
    let report = result.expect("overlay check succeeds");
    assert_eq!(report.overlay.samples, 200);
    assert_eq!(report.overlay.equal, 200);
    assert!((report.overlay.ratio - 1.0).abs() < f64::EPSILON);
    assert!(report.overlay.mismatches.is_empty());
    assert!(report.pass);

    // Locate the WWLK file on disk.
    let walk_dir = scene.walk_dir();
    let wwlk_path = fs::read_dir(&walk_dir)
        .expect("read walk dir")
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().is_some_and(|ext| ext == "wwlk"))
        .expect("one wwlk file exists");
    let original_wwlk = fs::read(&wwlk_path).expect("read wwlk");

    // 2. Patch every raster run's class byte in the WWLK to class 18 (obstructed) -> mismatches reported.
    let mut patched = original_wwlk.clone();
    let header = bakers::walk::read_wwlk_header(&patched).expect("valid header");
    let raster_end = 64 + usize::try_from(header.raster_bytes).unwrap();
    let mut offset = 64usize;
    while offset + 4 <= raster_end {
        // Flip any walkable class (1..=8) to 18 (obstructed) so sampled texels disagree.
        if (1..=8).contains(&patched[offset + 2]) {
            patched[offset + 2] = 18;
        }
        offset += 4;
    }
    fs::write(&wwlk_path, &patched).expect("write patched wwlk");

    let mut provider = SceneProvider { scene: &scene };
    let (result, _) = Capture::run(|| {
        run_check(
            scene.dir.path(),
            &probes_path,
            50,
            &elevators,
            &mut provider,
        )
    });
    let bad_report = result.expect("patched raster still runs and reports mismatches");
    assert!(!bad_report.overlay.mismatches.is_empty());
    let first = &bad_report.overlay.mismatches[0];
    assert_eq!(first.adt, "32_32");
    assert!(first.texel[0] < 512 && first.texel[1] < 512);
    assert_eq!(first.overlay_class, 18);
    assert!(first.navmesh_class.is_some());
    assert!(!bad_report.pass);

    // 3. Patch header wnav_sha8 (bytes 20..28) -> run error (exit 1, CliError::Navmesh).
    let mut bad_sha = original_wwlk;
    bad_sha[20] ^= 0xFF;
    fs::write(&wwlk_path, &bad_sha).expect("write bad-sha wwlk");

    let mut provider = SceneProvider { scene: &scene };
    let (result, _) = Capture::run(|| {
        run_check(
            scene.dir.path(),
            &probes_path,
            10,
            &elevators,
            &mut provider,
        )
    });
    let err = result.expect_err("wnav_sha8 mismatch must fail");
    assert!(matches!(err, CliError::Navmesh(_)), "got {err:?}");
}

#[test]
fn usage_errors_aggregate_five_problems_in_one_file() {
    let tiles_dir = TempDir::new();
    let bad_json = r#"{
  "version": 99,
  "probes": [
    {
      "name": "dup",
      "mapId": 4242,
      "from": [1e40, 0.0, null],
      "to": [10.0, 20.0, null],
      "profile": "teleport"
    },
    {
      "name": "dup",
      "mapId": 4242,
      "from": [0.0, 0.0, null],
      "to": [10.0, 20.0, null],
      "profile": "default"
    }
  ],
  "doorProbes": [],
  "snapPoints": []
}"#;
    let problems = parse_probes(bad_json.as_bytes(), tiles_dir.path())
        .expect_err("five problems must be reported");
    assert_eq!(problems.len(), 5, "problems: {problems:?}");
    assert!(problems.iter().any(|p| p.contains("version")));
    assert!(problems.iter().any(|p| p.contains("finite")));
    assert!(problems.iter().any(|p| p.contains("profile")));
    assert!(problems.iter().any(|p| p.contains("duplicate")));
    assert!(problems.iter().any(|p| p.contains("no nav index")));

    // Through run_check this maps to CliError::Usage (exit 2).
    let (_tmp, probes_path) = write_probes_file(bad_json);
    let scene = Scene::new(&[]);
    let mut provider = SceneProvider { scene: &scene };
    let err = run_check(tiles_dir.path(), &probes_path, 0, &[], &mut provider)
        .expect_err("bad probes file must return Usage error");
    assert!(matches!(err, CliError::Usage(_)), "got {err:?}");
}

#[test]
fn link_join_reports_mismatches_and_excludes_them_from_profile() {
    let (scene, _) = baked_fixture();
    // Pass an elevator with a modified geometry (different top Z) so geometryHash disagrees with index.
    let mut mismatched_elevator = fixture_elevator();
    mismatched_elevator.top[2] += 5.0;
    let probes_json = format!(
        r#"{{
  "version": 1,
  "probes": [
    {{
      "name": "lift-up",
      "mapId": {MAP_ID},
      "from": [-316.0, -285.0, {ground}],
      "to": [-316.0, -316.0, {top}],
      "profile": "default",
      "expectLinkIds": [1]
    }}
  ],
  "doorProbes": [],
  "snapPoints": [
    {{ "name": "g", "mapId": {MAP_ID}, "x": -100.0, "y": -100.0 }}
  ]
}}"#,
        ground = FLOOR_Z,
        top = FLOOR_Z + 2.0
    );
    let (_tmp, probes_path) = write_probes_file(&probes_json);
    let mut provider = SceneProvider { scene: &scene };
    let (result, _) = Capture::run(|| {
        run_check(
            scene.dir.path(),
            &probes_path,
            0,
            &[mismatched_elevator],
            &mut provider,
        )
    });
    let report = result.expect("runs with mismatched link");
    assert_eq!(
        report.links_mismatched,
        vec![LinkMismatch {
            map_id: MAP_ID,
            link_id: 1,
            reason: "geometry_hash_mismatch",
        }]
    );
    // Mismatched link 1 must be excluded from CostProfile so the lift probe cannot traverse it.
    let lift = &report.probes[0];
    assert_eq!(lift.status, ProbeStatus::Incomplete);
    assert!(lift.links_used.is_empty(), "link 1 must not be used");
    assert_eq!(lift.expect_link_ids_missing, vec![1]);
    assert!(!lift.pass);
}

#[test]
fn destructible_wmo_flag_reported_within_1yd_and_non_destructible_excluded() {
    let (scene, elevators) = baked_fixture();
    // Wall 5001 (MODF flag 0x1) spans X [-208.0, -205.0], Y [-232.0, -208.0].
    // Pillar 5002 (MODF flag 0) spans X [-170.5, -167.5], Y [-230.0, -214.0].
    let probes_json = format!(
        r#"{{
  "version": 1,
  "probes": [
    {{
      "name": "near-destructible-wall",
      "mapId": {MAP_ID},
      "from": [-212.0, -207.2, {FLOOR_Z}],
      "to": [-200.0, -207.2, {FLOOR_Z}],
      "profile": "default",
      "expectLinkIds": []
    }},
    {{
      "name": "near-non-destructible-pillar",
      "mapId": {MAP_ID},
      "from": [-172.0, -213.2, {FLOOR_Z}],
      "to": [-166.0, -213.2, {FLOOR_Z}],
      "profile": "default",
      "expectLinkIds": []
    }},
    {{
      "name": "far-from-wmos",
      "mapId": {MAP_ID},
      "from": [-100.0, -100.0, {FLOOR_Z}],
      "to": [-95.0, -100.0, {FLOOR_Z}],
      "profile": "default",
      "expectLinkIds": []
    }}
  ],
  "doorProbes": [],
  "snapPoints": []
}}"#
    );
    let (_tmp, probes_path) = write_probes_file(&probes_json);
    let mut provider = SceneProvider { scene: &scene };
    let (result, _) =
        Capture::run(|| run_check(scene.dir.path(), &probes_path, 0, &elevators, &mut provider));
    let report = result.expect("destructible WMO probe run succeeds");

    let near_wall = &report.probes[0];
    assert_eq!(near_wall.status, ProbeStatus::Complete);
    assert_eq!(near_wall.destructible, vec![5001]);

    let near_pillar = &report.probes[1];
    assert_eq!(near_pillar.status, ProbeStatus::Complete);
    assert!(
        near_pillar.destructible.is_empty(),
        "non-destructible WMOs must be excluded, got {:?}",
        near_pillar.destructible
    );

    let far = &report.probes[2];
    assert_eq!(far.status, ProbeStatus::Complete);
    assert!(
        far.destructible.is_empty(),
        "path far from destructible WMO must report none, got {:?}",
        far.destructible
    );
}

#[test]
fn parse_probes_fuzz_handles_adversarial_inputs_without_panicking() {
    let tiles_dir = TempDir::new();
    let hostile_inputs: &[&[u8]] = &[
        b"",
        b"null",
        b"[]",
        b"{",
        b"{}",
        b"{\"version\": 1, \"probes\": 123, \"doorProbes\": \"no\", \"snapPoints\": {}}",
        b"{\"version\": 1, \"probes\": [null, {}, {\"name\": \"\", \"mapId\": -1, \"from\": [1, 2], \"to\": [\"x\", null, true], \"expectLinkIds\": \"bad\"}]}",
        b"{\"version\": 1, \"snapPoints\": [{\"name\": \"a\", \"mapId\": 9999999999999, \"x\": \"NaN\", \"y\": 1e50}]}",
        &[0xFF, 0xFE, 0x00, 0x80],
    ];
    for input in hostile_inputs {
        let res = parse_probes(input, tiles_dir.path());
        assert!(res.is_err(), "hostile input should be rejected: {input:?}");
    }
}

#[test]
fn overlay_sampling_drops_cached_gathers_probes_and_resident_tiles() {
    let (scene, elevators) = baked_fixture();
    let (mut map, mismatches) =
        super::LoadedMap::load(scene.dir.path(), MAP_ID, &elevators).expect("load map");
    assert!(mismatches.is_empty());

    let adt = navmesh::AdtKey { ax: 32, ay: 32 };
    let mut provider = SceneProvider { scene: &scene };
    map.ensure_loaded(&[adt]).expect("load adt");
    map.ensure_gathered(adt, &mut provider).expect("gather adt");
    assert!(map.probe_of(adt).expect("probe adt").is_some());
    assert!(!map.gathers.is_empty());
    assert!(!map.probes.is_empty());
    assert!(!map.world.resident_adts().is_empty());

    let mut maps = BTreeMap::new();
    maps.insert(MAP_ID, map);
    let overlay =
        super::execute_overlay_sample(&mut maps, 200, &mut provider).expect("overlay sampling");
    assert_eq!(overlay.samples, 200);
    assert_eq!(overlay.equal, 200);
    assert!((overlay.ratio - 1.0).abs() < f64::EPSILON);

    let cleared = maps.get(&MAP_ID).expect("map present");
    assert!(
        cleared.gathers.is_empty(),
        "gathers cache must stay empty after overlay sampling"
    );
    assert!(
        cleared.probes.is_empty(),
        "probes cache must stay empty after overlay sampling"
    );
    assert!(
        cleared.world.resident_adts().is_empty(),
        "resident navmesh ADTs must be unloaded before overlay sweep"
    );
}
