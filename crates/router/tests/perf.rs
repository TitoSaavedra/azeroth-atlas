//! Deterministic LRU churn test of part 04 section 9.3.
//!
//! Runs 2,000 seeded random-walk requests over the synthetic 12-ADT golden world with the tile
//! budget forced to the bytes of 4 ADTs, asserting:
//! - resident bytes never exceed the budget after any commit,
//! - no pinned ADT is evicted (no ADT is ever reloaded within the same request),
//! - every lazy answer equals the all-resident answer of a second [`Router`] (via `json_eq_f64`),
//! - `edge_evals` never exceeds [`MAX_EDGE_EVALS`],
//! - zero chained fallbacks,
//! - ADTs loaded per request stay within the band preload's bound.

mod support;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, PoisonError};

use navmesh::{AdtKey, NavWorld, PreparedAdt, TILE_YD};
use router::api::{
    HearthstoneInput, HubFaction, MovementModeInput, Residency, RouteOptions, RouteResponseV1,
    RouterProfile, RouterRouteRequestV1, StopInput,
};
use router::budget::{MAX_EDGE_EVALS, RESIDENT_BYTES_PER_FILE_BYTE};
use router::model::VariantKind;
use router::router::Router;
use router::tilecache::{AdtFile, AdtLoader, LoadError, RouterConfig};

use support::json::json_eq_f64;
use support::world::{GOLDEN_MAP_ID, golden_route_data, golden_world};
use support::{ManualClock, SplitMix64};

/// Number of random-walk requests in the churn test (part 04 section 9.3).
const CHURN_REQUESTS: usize = 2_000;

/// Loader wrapper that tracks every ADT loaded during the current request so the test can assert
/// no pinned ADT is ever evicted and re-loaded mid-request.
struct ChurnLoader {
    files: BTreeMap<AdtKey, Vec<u8>>,
    loaded_in_request: Mutex<BTreeSet<AdtKey>>,
    reloaded_same_request: Mutex<u32>,
}

impl ChurnLoader {
    fn new(files: &BTreeMap<AdtKey, Vec<u8>>) -> Self {
        Self {
            files: files.clone(),
            loaded_in_request: Mutex::new(BTreeSet::new()),
            reloaded_same_request: Mutex::new(0),
        }
    }

    fn reset_request(&self) {
        let mut set = self
            .loaded_in_request
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        set.clear();
    }

    fn reloaded_count(&self) -> u32 {
        *self
            .reloaded_same_request
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

impl AdtLoader for ChurnLoader {
    fn load(
        &self,
        world: &NavWorld,
        adts: &[AdtFile],
    ) -> Vec<(AdtKey, Result<PreparedAdt, LoadError>)> {
        let mut seen = self
            .loaded_in_request
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let mut reloaded = self
            .reloaded_same_request
            .lock()
            .unwrap_or_else(PoisonError::into_inner);

        let mut out = Vec::with_capacity(adts.len());
        for file in adts {
            if !seen.insert(file.adt) {
                *reloaded = reloaded.saturating_add(1);
            }
            let Some(bytes) = self.files.get(&file.adt) else {
                out.push((file.adt, Err(LoadError::Read("NotFound".to_owned()))));
                continue;
            };
            let res = world
                .prepare(file.adt, bytes.clone())
                .map_err(LoadError::Prepare);
            out.push((file.adt, res));
        }
        out
    }
}

/// Measures the maximum single-ADT byte footprint in `golden_world()` (accounting for both actual
/// `resident_bytes` and `RESIDENT_BYTES_PER_FILE_BYTE * file_bytes` used by the pin cap) so the
/// churn budget is forced to the bytes of 4 ADTs.
fn four_adt_budget_bytes() -> u64 {
    let gw = golden_world();
    let world = NavWorld::new(gw.world.spec.clone()).expect("NavWorld::new");
    let mut max_adt_bytes: u64 = 0;
    for (adt, bytes) in &gw.world.wnav_bytes {
        let prepared = world.prepare(*adt, bytes.clone()).expect("prepare adt");
        let actual = u64::try_from(prepared.resident_bytes()).unwrap_or(u64::MAX);
        #[allow(
            clippy::cast_precision_loss,
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "small synthetic ADT file size fits cleanly in f64 and u64"
        )]
        let expected = ((bytes.len() as f64) * RESIDENT_BYTES_PER_FILE_BYTE).ceil() as u64;
        max_adt_bytes = max_adt_bytes.max(actual).max(expected);
    }
    max_adt_bytes.saturating_mul(4)
}

/// Compares a lazy response against an all-resident response via the U1 `json_eq_f64` helper,
/// normalizing only `timing.adtsLoaded` (which is 0 in all-resident mode and >= 0 in lazy mode).
fn assert_responses_equal(lazy: &RouteResponseV1, all_res: &RouteResponseV1, idx: usize) {
    let mut lazy_val = serde_json::to_value(lazy).expect("serialize lazy");
    let mut all_val = serde_json::to_value(all_res).expect("serialize all-resident");
    if let Some(obj) = lazy_val.get_mut("timing").and_then(|v| v.as_object_mut()) {
        obj.insert("adtsLoaded".to_owned(), serde_json::json!(0));
    }
    if let Some(obj) = all_val.get_mut("timing").and_then(|v| v.as_object_mut()) {
        obj.insert("adtsLoaded".to_owned(), serde_json::json!(0));
    }
    assert!(
        json_eq_f64(&lazy_val, &all_val),
        "request {idx}: lazy response differed from all-resident response"
    );
}

/// Returns true when `(x, y)` lies inside the lava pool or a multi-level/ramp footprint so the
/// ground random walk stays on open single-level mainland.
fn in_excluded_footprint(x: f64, y: f64) -> bool {
    let lava = (-625.0..=-575.0).contains(&x) && (-725.0..=-675.0).contains(&y);
    let plateau = (-785.0..=-645.0).contains(&x) && (-305.0..=-195.0).contains(&y);
    let building = (-335.0..=-165.0).contains(&x) && (-965.0..=-675.0).contains(&y);
    let hill = (-935.0..=-765.0).contains(&x) && (-935.0..=-765.0).contains(&y);
    lava || plateau || building || hill
}

/// Returns true when the segment `(x0, y0) -> (x1, y1)` (including the 60 yd escape radius) stays
/// within at most 2 ADTs so each request fits under the 2-ADT per-request pin cap (`budget / 2`).
fn fits_two_adts(x0: f64, y0: f64, x1: f64, y1: f64) -> bool {
    let margin = 70.0;
    let min_x = x0.min(x1) - margin;
    let max_x = x0.max(x1) + margin;
    let min_y = y0.min(y1) - margin;
    let max_y = y0.max(y1) + margin;
    let mut count = 0_u32;
    for ay in 32_u8..=34 {
        for ax in 32_u8..=35 {
            let b = AdtKey { ax, ay }.bounds();
            if b.min_x <= max_x && b.max_x >= min_x && b.min_y <= max_y && b.max_y >= min_y {
                count += 1;
            }
        }
    }
    count <= 2
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "deterministic 2,000-request churn harness checking all six section 9.3 invariants"
)]
fn churn_2000_requests_bounded_memory_and_stable_answers() {
    let gw = golden_world();
    let budget_bytes = four_adt_budget_bytes();
    assert!(budget_bytes > 0);

    let clock = Arc::new(ManualClock::new(1_000));
    let churn_loader = Arc::new(ChurnLoader::new(&gw.world.wnav_bytes));

    // 1. Lazy Router forced to the bytes of 4 ADTs.
    let lazy_router = Router::new(
        RouterConfig {
            tile_budget_bytes: budget_bytes,
        },
        churn_loader.clone(),
        clock.clone(),
    );
    // Pass total bytes > budget / 2 so residency is Lazy.
    let lazy_res = lazy_router.scan_complete(budget_bytes.saturating_mul(4));
    assert_eq!(lazy_res, Residency::Lazy);
    lazy_router
        .stage_map(gw.to_generation())
        .expect("stage lazy");
    lazy_router.install_route_data(golden_route_data("0000000000000001", None));

    // 2. Reference all-resident Router over the exact same world and route data.
    let all_router = Router::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(gw.world.loader()),
        clock,
    );
    let all_res = all_router.scan_complete(gw.world.total_file_bytes());
    assert_eq!(all_res, Residency::AllResident);
    all_router
        .stage_map(gw.to_generation())
        .expect("stage all-resident");
    all_router.install_route_data(golden_route_data("0000000000000001", None));

    // 3. Seeded random walk across the 9 mainland ADTs (x in [-1500, -100], y in [-1380, -100]).
    //    Steps stay within 240 yd so each request crosses ADT boundaries frequently while fitting
    //    within the 2-ADT per-request pin cap (`budget / 2`).
    let mut rng = SplitMix64::new(0x5EED_2000_C400_0001);
    let mut cur_x = -200.0_f64;
    let mut cur_y = -200.0_f64;

    let mut total_loads: u64 = 0;
    let mut total_evictions: u64 = 0;

    for i in 0..CHURN_REQUESTS {
        // Pick next walkable mainland waypoint 100..240 yd away, avoiding the lava pool center and
        // 4-way ADT corners so each request stays within the 2-ADT pin cap (`budget / 2`).
        let (next_x, next_y) = loop {
            let angle = rng.next_f64() * std::f64::consts::TAU;
            let dist = 100.0 + rng.next_f64() * 140.0;
            let nx = (cur_x + angle.cos() * dist).clamp(-1500.0, -100.0);
            let ny = (cur_y + angle.sin() * dist).clamp(-1380.0, -100.0);
            if !in_excluded_footprint(nx, ny)
                && (nx - cur_x).hypot(ny - cur_y) >= 40.0
                && fits_two_adts(cur_x, cur_y, nx, ny)
            {
                break (nx, ny);
            }
        };

        let req = RouterRouteRequestV1 {
            version: 1,
            request_id: format!("churn-{i}"),
            stops: vec![
                StopInput {
                    map_id: GOLDEN_MAP_ID,
                    x: cur_x,
                    y: cur_y,
                    z: None,
                },
                StopInput {
                    map_id: GOLDEN_MAP_ID,
                    x: next_x,
                    y: next_y,
                    z: None,
                },
            ],
            options: Some(RouteOptions {
                variants: Some(vec![VariantKind::Fastest, VariantKind::GroundOnly]),
                avoid_steep: Some(false),
                use_hearthstone: Some(false),
                densify_yd: Some(4.0),
            }),
            profile: RouterProfile {
                faction: HubFaction::Alliance,
                level: 60,
                movement_mode: MovementModeInput::Walk,
                speed_bonus_pct: 0,
                locked_taxi_node_ids: Vec::new(),
                hearthstone: HearthstoneInput {
                    enabled: false,
                    npc_id: None,
                    bind: None,
                },
                enemy_hub_warnings: false,
            },
        };

        churn_loader.reset_request();
        let (lazy_resp, lazy_stats) = lazy_router.plan(&req).expect("lazy churn plan");
        let (all_resp, _all_stats) = all_router.plan(&req).expect("all-resident churn plan");

        // 1. Resident bytes never above the budget after any commit.
        let (_, health) = lazy_router.health();
        let resident_total: u64 = health.maps.iter().map(|m| m.resident_bytes).sum();
        assert!(
            resident_total <= budget_bytes,
            "request {i}: resident_bytes {resident_total} exceeded budget {budget_bytes}"
        );

        // 2. No pinned ADT evicted (none reloaded within the same request).
        assert_eq!(
            churn_loader.reloaded_count(),
            0,
            "request {i}: pinned ADT was evicted and reloaded mid-request"
        );

        // 3. Every answer equals the all-resident answer.
        assert_responses_equal(&lazy_resp, &all_resp, i);

        // 4. edge_evals never above MAX_EDGE_EVALS.
        assert!(
            lazy_stats.edge_evals <= MAX_EDGE_EVALS,
            "request {i}: edge_evals {} exceeded MAX_EDGE_EVALS ({MAX_EDGE_EVALS})",
            lazy_stats.edge_evals
        );

        // 5. No chained fallback.
        assert_eq!(
            lazy_stats.chained_fallbacks, 0,
            "request {i}: unexpected chained fallback"
        );

        // 6. ADTs loaded per request within the band preload's bound.
        let dist = (next_x - cur_x).hypot(next_y - cur_y);
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "small positive band bound fits in u32"
        )]
        let band_bound = (((dist / TILE_YD).ceil() as u32) + 2) * 3;
        assert!(
            lazy_stats.adts_loaded <= band_bound,
            "request {i}: adts_loaded {} exceeded band bound {band_bound}",
            lazy_stats.adts_loaded
        );

        total_loads += u64::from(lazy_stats.adts_loaded);
        total_evictions += u64::from(lazy_stats.adts_evicted);

        cur_x = next_x;
        cur_y = next_y;
    }

    assert!(
        total_loads > 0 && total_evictions > 0,
        "churn walk must exercise LRU loads ({total_loads}) and evictions ({total_evictions})"
    );
}
