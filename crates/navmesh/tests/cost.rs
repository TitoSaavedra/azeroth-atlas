//! The cost inputs of the queries: profile validation, the penalty factor and the region rule seam.

use navmesh::{
    AreaSet, CostProblem, CostProfile, NavError, PenaltyFactor, RegionCost, RegionRule,
    SurfaceArea, WorldPoint,
};

/// Costs of 1.0 for every area, entry 0 included.
const FLAT: [f32; 9] = [1.0; 9];

/// The areas of the default exclusion: only `Hazard`.
fn hazard_only() -> AreaSet {
    AreaSet::default().with(SurfaceArea::Hazard)
}

/// The problems of a refused profile.
fn problems(result: Result<CostProfile, NavError>) -> Vec<CostProblem> {
    match result {
        Err(NavError::InvalidCost(list)) => list,
        other => panic!("expected invalid cost, got {other:?}"),
    }
}

#[test]
fn a_valid_profile_is_built() {
    let links = vec![(7, 12.5), (3, 0.0)];
    let built = CostProfile::new(FLAT, hazard_only(), 7.0, links, 1.0);
    assert!(built.is_ok());
}

#[test]
fn every_problem_is_reported_at_once() {
    let mut costs = FLAT;
    costs[SurfaceArea::Ground as usize] = 0.5;
    costs[SurfaceArea::Steep as usize] = f32::NAN;
    let reported = problems(CostProfile::new(
        costs,
        AreaSet::default(),
        0.0,
        vec![(5, -1.0), (9, 1.0), (9, 2.0)],
        0.5,
    ));
    assert_eq!(
        reported,
        [
            CostProblem::AreaCostNotFinite(SurfaceArea::Steep),
            CostProblem::AreaCostBelowOne(SurfaceArea::Ground),
            CostProblem::HazardIncluded,
            CostProblem::RefSpeedInvalid,
            CostProblem::LinkTimeInvalid(5),
            CostProblem::DuplicateLink(9),
            CostProblem::IndoorFactorInvalid,
        ]
    );
}

#[test]
fn an_area_cost_of_exactly_one_is_accepted_and_just_below_is_refused() {
    let mut costs = FLAT;
    costs[SurfaceArea::DeepWater as usize] = 1.0;
    assert!(CostProfile::new(costs, hazard_only(), 7.0, Vec::new(), 1.0).is_ok());
    costs[SurfaceArea::DeepWater as usize] = 0.999;
    let reported = problems(CostProfile::new(costs, hazard_only(), 7.0, Vec::new(), 1.0));
    assert_eq!(
        reported,
        [CostProblem::AreaCostBelowOne(SurfaceArea::DeepWater)]
    );
}

#[test]
fn a_cost_that_is_not_finite_is_refused() {
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut costs = FLAT;
        costs[SurfaceArea::Ground as usize] = bad;
        let reported = problems(CostProfile::new(costs, hazard_only(), 7.0, Vec::new(), 1.0));
        assert_eq!(
            reported,
            [CostProblem::AreaCostNotFinite(SurfaceArea::Ground)]
        );
    }
}

#[test]
fn the_cost_of_an_excluded_area_and_entry_zero_are_never_checked() {
    let mut costs = FLAT;
    costs[0] = f32::NAN;
    costs[SurfaceArea::Fatigue as usize] = f32::NAN;
    costs[SurfaceArea::Hazard as usize] = 0.0;
    let excluded = hazard_only().with(SurfaceArea::Fatigue);
    assert!(CostProfile::new(costs, excluded, 7.0, Vec::new(), 1.0).is_ok());
}

#[test]
fn hazard_must_be_excluded_even_when_other_areas_are() {
    let excluded = AreaSet::default().with(SurfaceArea::Fatigue);
    let reported = problems(CostProfile::new(FLAT, excluded, 7.0, Vec::new(), 1.0));
    assert_eq!(reported, [CostProblem::HazardIncluded]);
}

#[test]
fn the_reference_speed_must_be_finite_and_positive() {
    for bad in [0.0, -1.0, f32::NAN, f32::INFINITY] {
        let reported = problems(CostProfile::new(FLAT, hazard_only(), bad, Vec::new(), 1.0));
        assert_eq!(reported, [CostProblem::RefSpeedInvalid], "{bad}");
    }
    assert!(CostProfile::new(FLAT, hazard_only(), f32::MIN_POSITIVE, Vec::new(), 1.0).is_ok());
}

#[test]
fn a_link_time_must_be_finite_and_not_negative() {
    for bad in [-0.001, f32::NAN, f32::INFINITY] {
        let reported = problems(CostProfile::new(
            FLAT,
            hazard_only(),
            7.0,
            vec![(4, 1.0), (8, bad)],
            1.0,
        ));
        assert_eq!(reported, [CostProblem::LinkTimeInvalid(8)]);
    }
    let zero = CostProfile::new(FLAT, hazard_only(), 7.0, vec![(4, 0.0)], 1.0);
    assert!(zero.is_ok());
}

#[test]
fn a_repeated_link_id_is_reported_once() {
    let reported = problems(CostProfile::new(
        FLAT,
        hazard_only(),
        7.0,
        vec![(2, 1.0), (6, 1.0), (2, 1.0), (2, 3.0), (6, 2.0)],
        1.0,
    ));
    assert_eq!(
        reported,
        [CostProblem::DuplicateLink(2), CostProblem::DuplicateLink(6)]
    );
}

#[test]
fn the_indoor_factor_must_be_finite_and_at_least_one() {
    for bad in [0.999, 0.0, f32::NAN, f32::INFINITY] {
        let reported = problems(CostProfile::new(FLAT, hazard_only(), 7.0, Vec::new(), bad));
        assert_eq!(reported, [CostProblem::IndoorFactorInvalid], "{bad}");
    }
    assert!(CostProfile::new(FLAT, hazard_only(), 7.0, Vec::new(), 1.0).is_ok());
    assert!(CostProfile::new(FLAT, hazard_only(), 7.0, Vec::new(), 2.5).is_ok());
}

#[test]
fn a_penalty_factor_is_finite_and_at_least_one() {
    assert!(PenaltyFactor::new(0.5).is_none());
    assert!(PenaltyFactor::new(0.999).is_none());
    assert!(PenaltyFactor::new(f32::NAN).is_none());
    assert!(PenaltyFactor::new(f32::INFINITY).is_none());
    assert!(PenaltyFactor::new(f32::NEG_INFINITY).is_none());
    let one = PenaltyFactor::new(1.0).unwrap();
    assert!((one.get() - 1.0).abs() < f32::EPSILON);
    let big = PenaltyFactor::new(40.0).unwrap();
    assert!((big.get() - 40.0).abs() < f32::EPSILON);
}

/// A rule that blocks the south of the origin, slows the east and leaves the rest free.
struct Zones;

impl RegionRule for Zones {
    fn rule(&self, centroid: WorldPoint) -> RegionCost {
        if centroid.x < 0.0 {
            return RegionCost::Blocked;
        }
        match PenaltyFactor::new(2.0) {
            Some(factor) if centroid.y < 0.0 => RegionCost::Penalty(factor),
            _ => RegionCost::Free,
        }
    }
}

#[test]
fn a_region_rule_answers_per_centroid() {
    let at = |x: f32, y: f32| WorldPoint { x, y, z: 0.0 };
    let rule = Zones;
    assert_eq!(rule.rule(at(-1.0, 0.0)), RegionCost::Blocked);
    assert_eq!(rule.rule(at(1.0, 1.0)), RegionCost::Free);
    let slowed = rule.rule(at(1.0, -1.0));
    assert_eq!(
        slowed,
        RegionCost::Penalty(PenaltyFactor::new(2.0).unwrap())
    );
}
