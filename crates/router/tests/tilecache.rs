//! Unit and integration tests for `tilecache` (U15, U16, seeded ledger property) and `budget`
//! memory constants (part 04 sections 3.2 and 3.4).

mod support;

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use navmesh::{AdtKey, Generation};
use router::api::Residency;
use router::budget::{
    EDGE_CACHE_MAX_BYTES, QUERY_BYTES_LARGE, QUERY_BYTES_SMALL, RESIDENT_BYTES_PER_FILE_BYTE,
    ROUTE_DATA_BYTES, RUNTIME_BYTES, SLOT_PAGE_BYTES, memory_bound_bytes,
};
use router::clock::Deadline;
use router::cost::CostModel;
use router::navoracle::NavOracles;
use router::oracle::{OracleError, OracleSet, SnapInput, SnapResult, SnapRule};
use router::tilecache::{LedgerKey, ResidencyLedger, RouterConfig, TileCache, decide_residency};

use support::world::{BuiltWorld, flat_floor_2x2};
use support::{ManualClock, SplitMix64, default_constants};

fn shared_flat_world() -> &'static BuiltWorld {
    static WORLD: OnceLock<BuiltWorld> = OnceLock::new();
    WORLD.get_or_init(|| flat_floor_2x2(0, Generation(1)))
}

fn ledger_key(map_id: u32, gen_id: u64, ax: u8, ay: u8) -> LedgerKey {
    LedgerKey {
        map_id,
        generation: Generation(gen_id),
        adt: AdtKey { ax, ay },
    }
}

#[test]
fn u15_ledger_budget_lru_eviction_and_pinned_protection() {
    let mut ledger = ResidencyLedger::new(1_000);
    assert_eq!(ledger.budget_bytes(), 1_000);
    assert_eq!(ledger.pin_cap_bytes(), 500);

    let k1 = ledger_key(0, 1, 32, 32);
    let k2 = ledger_key(0, 1, 33, 32);
    let k3 = ledger_key(0, 1, 32, 33);

    // Admit k1 (400, pinned) and k2 (400, unpinned).
    assert!(ledger.admit(k1, 400, true).expect("admit k1").is_empty());
    assert!(ledger.admit(k2, 400, false).expect("admit k2").is_empty());
    assert_eq!(ledger.resident_bytes(), 800);
    assert!(ledger.is_pinned(k1));
    assert!(!ledger.is_pinned(k2));

    // Admit k3 (400, unpinned): k1 is older but pinned, so k2 must be evicted instead of k1.
    let evicted = ledger.admit(k3, 400, false).expect("admit k3");
    assert_eq!(evicted, vec![k2]);
    assert!(ledger.contains(k1));
    assert!(!ledger.contains(k2));
    assert!(ledger.contains(k3));
    assert!(ledger.resident_bytes() <= 1_000);

    // Pin k3 as well: now 800 bytes are pinned. Trying to admit 400 bytes cannot evict either -> E11.
    assert!(ledger.pin(k3));
    let k4 = ledger_key(0, 1, 33, 33);
    let err = ledger
        .admit(k4, 400, false)
        .expect_err("all entries pinned must refuse commit");
    assert!(matches!(err, OracleError::PinCapExceeded));
    assert_eq!(ledger.resident_bytes(), 800);

    // Per-request pin cap check at budget / 2 (500).
    assert_eq!(ledger.check_pin_cap(200, 300).expect("within cap"), 500);
    let cap_err = ledger
        .check_pin_cap(200, 301)
        .expect_err("above budget / 2 must return E11");
    assert!(matches!(cap_err, OracleError::PinCapExceeded));

    // Unpin k1 and touch k3, then admit k4 (400): k1 is now unpinned and evicted.
    ledger.unpin(k1);
    ledger.touch(k3);
    let evicted2 = ledger.admit(k4, 400, false).expect("admit k4");
    assert_eq!(evicted2, vec![k1]);
    assert!(ledger.resident_bytes() <= 1_000);
}

#[test]
fn u15_residency_decision_at_half_budget_with_factor_and_sticky_once() {
    assert!((RESIDENT_BYTES_PER_FILE_BYTE - 3.5).abs() < f64::EPSILON);
    // Budget = 1400 -> half = 700. 3.5 * 200 = 700 <= 700 -> AllResident.
    assert_eq!(decide_residency(200, 1_400), Residency::AllResident);
    // 3.5 * 201 = 703.5 -> ceil 704 > 700 -> Lazy.
    assert_eq!(decide_residency(201, 1_400), Residency::Lazy);
    // Zero budget: 0 file bytes -> AllResident; 1 file byte -> Lazy.
    assert_eq!(decide_residency(0, 0), Residency::AllResident);
    assert_eq!(decide_residency(1, 0), Residency::Lazy);

    // TileCache::set_residency decides once and never switches Lazy back to AllResident.
    let world = shared_flat_world();
    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 1_000,
        },
        Arc::new(world.loader()),
    );
    assert_eq!(cache.set_residency(300), Residency::Lazy);
    assert_eq!(cache.set_residency(10), Residency::Lazy);
    assert_eq!(cache.residency(), Residency::Lazy);
}

#[test]
fn u15_all_resident_falls_back_to_lazy_when_measured_bytes_cross_half_budget() {
    let world = shared_flat_world();
    // First measure the true resident bytes of all 4 ADTs by building in a generous AllResident cache.
    let big_cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(world.loader()),
    );
    assert_eq!(
        big_cache.set_residency(world.total_file_bytes()),
        Residency::AllResident
    );
    let (_big_slot, big_report) = big_cache
        .build_slot(world.to_generation())
        .expect("build_slot");
    assert_eq!(big_report.adts_loaded, 4);
    assert!(!big_report.residency_fallback);
    assert!(big_report.resident_bytes > 0);

    // Choose a budget whose half_budget is strictly below the 4-ADT measured resident_bytes,
    // while passing a tiny total_file_bytes to set_residency so the cache starts AllResident.
    let tight_budget = big_report.resident_bytes;
    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: tight_budget,
        },
        Arc::new(world.loader()),
    );
    assert_eq!(cache.set_residency(1), Residency::AllResident);

    let (_slot, report) = cache
        .build_slot(world.to_generation())
        .expect("build_slot with fallback");
    assert!(report.residency_fallback);
    assert!(report.adts_loaded < 4);
    assert!(report.resident_bytes <= tight_budget / 2);
    assert_eq!(cache.residency(), Residency::Lazy);
    // Calling set_residency again never switches back to AllResident.
    assert_eq!(cache.set_residency(1), Residency::Lazy);
}

#[test]
fn u16_swap_keeps_old_world_for_inflight_request_and_drops_after() {
    let world_g1 = shared_flat_world();
    let mut world_g2 = world_g1.clone();
    world_g2.generation = Generation(2);
    world_g2.spec.generation = Generation(2);

    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(world_g1.loader()),
    );
    assert_eq!(
        cache.set_residency(world_g1.total_file_bytes()),
        Residency::AllResident
    );

    let (slot1, report1) = cache
        .build_slot(world_g1.to_generation())
        .expect("stage gen 1");
    assert!(cache.swap(slot1).is_none());
    let g1_bytes = report1.resident_bytes;
    assert_eq!(cache.resident_bytes(), g1_bytes);

    // Start an in-flight request scope that acquires map 0 (gen 1).
    let clock = ManualClock::new(0);
    let model = CostModel::for_terminals(&default_constants(), &[]).expect("cost model");
    let mut inflight = NavOracles::new(&cache, &model, &clock, Deadline::after(&clock, 5_000));
    let snap_before = inflight
        .oracle(0)
        .expect("map 0 present")
        .snap(
            SnapInput {
                map_id: 0,
                x: -100.0,
                y: -100.0,
                z: None,
                radius_yd: 40.0,
                rule: SnapRule::UserStop,
            },
            model.cost_profile(),
        )
        .expect("snap on gen 1");
    assert!(matches!(snap_before, SnapResult::Snapped { .. }));

    // Stage and swap in gen 2 while `inflight` still holds gen 1.
    let (slot2, report2) = cache
        .build_slot(world_g2.to_generation())
        .expect("stage gen 2");
    let old = cache.swap(slot2);
    assert!(old.is_some());
    drop(old);

    // Gen 1 is still held by `inflight`, so both worlds count in `cache.resident_bytes()`.
    let g2_bytes = report2.resident_bytes;
    assert_eq!(cache.resident_bytes(), g1_bytes + g2_bytes);
    assert_eq!(
        cache.slot(0).expect("active slot").generation(),
        Generation(2)
    );

    // In-flight request can still query its old world.
    let snap_during = inflight
        .oracle(0)
        .expect("inflight map 0")
        .snap(
            SnapInput {
                map_id: 0,
                x: -200.0,
                y: -200.0,
                z: None,
                radius_yd: 40.0,
                rule: SnapRule::UserStop,
            },
            model.cost_profile(),
        )
        .expect("snap on gen 1 during swap");
    assert!(matches!(snap_during, SnapResult::Snapped { .. }));

    // Dropping `inflight` releases the last Arc to gen 1; its resident bytes drop immediately.
    drop(inflight);
    assert_eq!(cache.resident_bytes(), g2_bytes);

    // Removing the map drops gen 2 as well.
    cache.remove(0);
    assert!(cache.slot(0).is_none());
    assert_eq!(cache.resident_bytes(), 0);
}

#[test]
fn u16_unloadable_adt_is_not_retried_in_its_generation() {
    let world = shared_flat_world();
    let failing_adt = AdtKey { ax: 32, ay: 32 };
    let loader = Arc::new(world.loader().with_failure(failing_adt));

    // Lazy mode so the ADT is loaded on demand.
    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::clone(&loader) as Arc<dyn router::tilecache::AdtLoader>,
    );
    // Do not switch to AllResident; stays Lazy.
    let (slot, _) = cache.build_slot(world.to_generation()).expect("build lazy");
    cache.swap(slot);

    let clock = ManualClock::new(0);
    let model = CostModel::for_terminals(&default_constants(), &[]).expect("cost model");
    let input = SnapInput {
        map_id: 0,
        x: -100.0,
        y: -100.0,
        z: None,
        radius_yd: 40.0,
        rule: SnapRule::UserStop,
    };

    // First snap tries to load (32, 32), fails, marks it unloadable and reports tiles_missing.
    let mut oracles1 = NavOracles::new(&cache, &model, &clock, Deadline::after(&clock, 5_000));
    let res1 = oracles1
        .oracle(0)
        .expect("map 0")
        .snap(input, model.cost_profile())
        .expect("snap 1");
    assert!(matches!(
        res1,
        SnapResult::TooFar {
            tiles_missing: true,
            ..
        }
    ));
    assert_eq!(loader.load_count(failing_adt), 1);

    // Second snap in a new request scope must NOT retry loading (32, 32) in the same generation.
    let mut oracles2 = NavOracles::new(&cache, &model, &clock, Deadline::after(&clock, 5_000));
    let res2 = oracles2
        .oracle(0)
        .expect("map 0")
        .snap(input, model.cost_profile())
        .expect("snap 2");
    assert!(matches!(
        res2,
        SnapResult::TooFar {
            tiles_missing: true,
            ..
        }
    ));
    assert_eq!(loader.load_count(failing_adt), 1);
}

#[test]
fn property_1000_random_admit_release_sequences_preserve_budget_and_pins() {
    let mut rng = SplitMix64::new(0x5EED_CAFE_2026_0015);
    let budget = 2_000_u64;
    let mut ledger = ResidencyLedger::new(budget);
    let mut pinned_keys: BTreeSet<LedgerKey> = BTreeSet::new();

    for _ in 0..1_000 {
        let ax = u8::try_from(rng.next_usize(12)).unwrap_or(0);
        let key = ledger_key(0, 1, ax, 0);
        let action = rng.next_usize(10);

        if action < 6 {
            // Admit with random size in [100, 600], optionally pinned.
            let size = 100 + (rng.next_u64() % 501);
            let want_pin = rng.next_usize(3) == 0;
            let was_pinned = pinned_keys.contains(&key);
            if let Ok(evicted) = ledger.admit(key, size, want_pin && !was_pinned) {
                for ev in &evicted {
                    assert!(!pinned_keys.contains(ev), "pinned key {ev:?} was evicted");
                }
                if want_pin {
                    pinned_keys.insert(key);
                }
            }
        } else if action < 9 {
            // Release a random currently pinned key.
            if !pinned_keys.is_empty() {
                let idx = rng.next_usize(pinned_keys.len());
                if let Some(&release_key) = pinned_keys.iter().nth(idx) {
                    ledger.unpin(release_key);
                    pinned_keys.remove(&release_key);
                }
            }
        } else {
            // Touch an existing key.
            ledger.touch(key);
        }

        assert!(
            ledger.active_resident_bytes() <= budget,
            "active resident bytes {} exceeded budget {budget}",
            ledger.active_resident_bytes()
        );
        assert!(
            ledger.resident_bytes() <= budget,
            "resident bytes {} exceeded budget {budget}",
            ledger.resident_bytes()
        );
        for &pk in &pinned_keys {
            assert!(
                ledger.contains(pk) && ledger.is_pinned(pk),
                "pinned key {pk:?} disappeared from ledger"
            );
        }
    }
}

#[test]
fn budget_memory_bound_matches_section_3_4_formula() {
    let mib = 1024_u64 * 1024;
    assert_eq!(QUERY_BYTES_LARGE, 7 * 512 * 1024);
    assert_eq!(QUERY_BYTES_SMALL, 256 * 1024);
    assert_eq!(SLOT_PAGE_BYTES, 64 * 1024);
    assert_eq!(ROUTE_DATA_BYTES, 32 * mib);
    assert_eq!(RUNTIME_BYTES, 32 * mib);

    // Section 3.4 worked example: B = 384 MiB, W = 4, I + S = 32 MiB -> 958 MiB.
    let bound = memory_bound_bytes(384 * mib, 4, 24 * mib, 8 * mib);
    let expected = 2 * 384 * mib
        + 4 * 2 * (QUERY_BYTES_LARGE + QUERY_BYTES_SMALL)
        + 32 * mib
        + 2 * ROUTE_DATA_BYTES
        + (EDGE_CACHE_MAX_BYTES as u64)
        + RUNTIME_BYTES;
    assert_eq!(bound, expected);
    assert_eq!(bound, 958 * mib);

    // Saturates cleanly without panicking on extreme inputs.
    assert_eq!(
        memory_bound_bytes(u64::MAX, u32::MAX, u64::MAX, u64::MAX),
        u64::MAX
    );
}

#[test]
fn u15_tilecache_evicts_unpinned_adt_from_live_world_in_lazy_mode() {
    let world = shared_flat_world();
    let max_adt_file = world
        .files
        .iter()
        .map(|f| f.bytes)
        .max()
        .expect("at least one ADT");

    // First measure single-ADT resident bytes to pick a tight budget that fits 2 ADTs (< 3 ADTs)
    // while pin_cap = budget / 2 fits 1 ADT per request.
    let probe_cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(world.loader()),
    );
    let _ = probe_cache.set_residency(world.total_file_bytes());
    let (probe_slot, _) = probe_cache
        .build_slot(world.to_generation())
        .expect("probe slot");
    assert_eq!(probe_slot.links().len(), 0);
    let one_adt_resident = probe_slot.resident_bytes() / 4;
    drop(probe_slot);

    // Budget fits 2 ADTs cleanly (and pin_cap = budget / 2 fits 1 ADT per request),
    // so loading a 3rd ADT in a new request must evict the LRU ADT.
    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "small synthetic ADT file size fits cleanly in f64 and u64"
    )]
    let expected_one = ((max_adt_file as f64) * RESIDENT_BYTES_PER_FILE_BYTE).ceil() as u64;
    let budget = (expected_one * 2 + 1024).max(one_adt_resident * 2 + 1024);
    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: budget,
        },
        Arc::new(world.loader()),
    );
    let (slot, _) = cache.build_slot(world.to_generation()).expect("build lazy");
    cache.swap(slot);

    let clock = ManualClock::new(0);
    let model = cost_model();

    // Load 4 distinct ADTs one per request scope (each scope drops and unpins its ADT).
    let points = [
        (-100.0, -100.0), // (32, 32)
        (-100.0, -700.0), // (33, 32)
        (-700.0, -100.0), // (32, 33)
        (-700.0, -700.0), // (33, 33)
    ];
    let mut total_evicted = 0_u32;
    for (x, y) in points {
        let mut oracles = NavOracles::new(&cache, &model, &clock, Deadline::after(&clock, 5_000));
        let res = oracles
            .oracle(0)
            .expect("map 0")
            .snap(
                SnapInput {
                    map_id: 0,
                    x,
                    y,
                    z: None,
                    radius_yd: 40.0,
                    rule: SnapRule::UserStop,
                },
                model.cost_profile(),
            )
            .expect("lazy snap");
        assert!(matches!(res, SnapResult::Snapped { .. }));
        total_evicted += oracles.stats().adts_evicted;
        assert!(cache.resident_bytes() <= budget);
    }
    // Verify ledger entry_bytes/remove helpers too.
    let mut ledger = ResidencyLedger::new(1_000);
    let k = ledger_key(0, 1, 32, 32);
    assert!(ledger.admit(k, 250, false).is_ok());
    assert_eq!(ledger.entry_bytes(k), Some(250));
    assert_eq!(ledger.remove(k), Some(250));
    assert_eq!(ledger.entry_bytes(k), None);
    assert!(
        total_evicted > 0,
        "expected at least one LRU eviction in lazy mode"
    );
}

fn cost_model() -> CostModel {
    CostModel::for_terminals(&default_constants(), &[]).expect("cost model")
}

#[test]
fn u15_concurrent_lazy_eviction_and_commit_has_no_adapter_errors() {
    let world = shared_flat_world();
    let max_adt_file = world
        .files
        .iter()
        .map(|f| f.bytes)
        .max()
        .expect("at least one ADT");

    let probe_cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(world.loader()),
    );
    let _ = probe_cache.set_residency(world.total_file_bytes());
    let (probe_slot, _) = probe_cache
        .build_slot(world.to_generation())
        .expect("probe slot");
    let one_adt_resident = probe_slot.resident_bytes() / 4;
    drop(probe_slot);

    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "small synthetic ADT file size fits cleanly in f64 and u64"
    )]
    let expected_one = ((max_adt_file as f64) * RESIDENT_BYTES_PER_FILE_BYTE).ceil() as u64;
    // Budget fits ~2.5 ADTs so concurrent 4-thread snaps force continuous LRU eviction + commit races.
    let budget = (expected_one * 2 + 1024).max(one_adt_resident * 2 + 1024);
    let cache = Arc::new(TileCache::new(
        RouterConfig {
            tile_budget_bytes: budget,
        },
        Arc::new(world.loader()),
    ));
    let (slot, _) = cache.build_slot(world.to_generation()).expect("build lazy");
    cache.swap(slot);

    let clock = ManualClock::new(0);
    let model = cost_model();
    let points = [
        (-100.0, -100.0),
        (-100.0, -700.0),
        (-700.0, -100.0),
        (-700.0, -700.0),
    ];

    let succeeded = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for tid in 0..4_usize {
            let cache_ref = &cache;
            let clock_ref = &clock;
            let model_ref = &model;
            let ok_ref = &succeeded;
            scope.spawn(move || {
                for step in 0..40_usize {
                    let (x, y) = points[(tid + step) % points.len()];
                    let mut oracles = NavOracles::new(
                        cache_ref,
                        model_ref,
                        clock_ref,
                        Deadline::after(clock_ref, 5_000),
                    );
                    let res = oracles.oracle(0).expect("map 0").snap(
                        SnapInput {
                            map_id: 0,
                            x,
                            y,
                            z: None,
                            radius_yd: 40.0,
                            rule: SnapRule::UserStop,
                        },
                        model_ref.cost_profile(),
                    );
                    match res {
                        Ok(SnapResult::Snapped { .. }) => {
                            ok_ref.fetch_add(1, Ordering::Relaxed);
                        }
                        Err(OracleError::PinCapExceeded) => {}
                        Err(OracleError::Adapter(err)) => {
                            panic!("concurrent lazy snap raised Adapter error: {err}");
                        }
                        other => panic!("unexpected concurrent lazy snap outcome: {other:?}"),
                    }
                }
            });
        }
    });
    assert!(succeeded.load(Ordering::Relaxed) > 0);
}
