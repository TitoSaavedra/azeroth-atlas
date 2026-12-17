//! Route variant selection, `safer` gating, `fullyAvoidsDanger` and `sameAs` deduplication.

use std::cmp::Ordering;

use crate::api::UnavailableCode;
use crate::model::VariantKind;
use crate::search::{RouteEdge, SegmentRoute};

/// Outcome of planning one variant across all segments of a request.
#[derive(Clone, Debug, PartialEq)]
pub enum VariantOutcome {
    /// Every segment of the variant succeeded.
    Planned(Vec<SegmentRoute>),
    /// No route existed for this variant.
    NoRoute,
    /// The variant was not requested.
    NotRequested,
}

/// Planned outcomes for all four variants before selection and deduplication.
#[derive(Clone, Debug, PartialEq)]
pub struct VariantOutcomes {
    /// Fastest variant outcome (always computed by the router).
    pub fastest: VariantOutcome,
    /// Safer variant outcome.
    pub safer: VariantOutcome,
    /// Cheapest variant outcome.
    pub cheapest: VariantOutcome,
    /// Ground-only variant outcome.
    pub ground_only: VariantOutcome,
}

/// One variant selected for the response, in response order (`fastest`, `safer`, `cheapest`, `groundOnly`).
#[derive(Clone, Debug, PartialEq)]
pub struct ShownVariant {
    /// Variant kind.
    pub kind: VariantKind,
    /// Earlier shown variant with the exact same edge sequence, if any.
    pub same_as: Option<VariantKind>,
    /// `Some(true)` on `safer` when `(danger_s, danger_stops) == (0.0, 0)`, `Some(false)` when `safer` still
    /// has residual danger, and `None` on all other variants.
    pub fully_avoids_danger: Option<bool>,
    /// Planned segments of this variant.
    pub segments: Vec<SegmentRoute>,
}

/// Result of [`select_variants`]: the shown variants in order and the absent variants with their codes.
#[derive(Clone, Debug, PartialEq)]
pub struct VariantSelection {
    /// Variants to include in `response.variants`.
    pub shown: Vec<ShownVariant>,
    /// Variants to include in `response.unavailable`.
    pub unavailable: Vec<(VariantKind, UnavailableCode)>,
}

/// Totals `(danger_s, danger_stops)` across all segments of a variant.
fn total_danger(segments: &[SegmentRoute]) -> (f64, u32) {
    let mut danger_s = 0.0_f64;
    let mut danger_stops = 0_u32;
    for segment in segments {
        danger_s += segment.danger_s;
        danger_stops = danger_stops.saturating_add(segment.danger_stops);
    }
    (danger_s, danger_stops)
}

/// Returns true when `(a_s, a_stops)` is strictly lower than `(b_s, b_stops)` lexicographically.
fn is_strictly_safer(a: (f64, u32), b: (f64, u32)) -> bool {
    match a.0.total_cmp(&b.0) {
        Ordering::Less => true,
        Ordering::Equal => a.1 < b.1,
        Ordering::Greater => false,
    }
}

/// Returns true when two variants have the exact same edge sequence across every segment.
fn same_edge_sequence(a: &[SegmentRoute], b: &[SegmentRoute]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter()
        .zip(b.iter())
        .all(|(seg_a, seg_b)| edges_equal(&seg_a.edges, &seg_b.edges))
}

/// Compares two segment edge lists for equality.
fn edges_equal(a: &[RouteEdge], b: &[RouteEdge]) -> bool {
    a == b
}

/// Applies the variant visibility, `safer` gating, `fullyAvoidsDanger` and `sameAs` deduplication rules.
///
/// Output order is always `VariantKind::ALL` (`fastest`, `safer`, `cheapest`, `groundOnly`).
#[must_use]
pub fn select_variants(requested: &[VariantKind], outcomes: VariantOutcomes) -> VariantSelection {
    let fastest_danger = match &outcomes.fastest {
        VariantOutcome::Planned(segments) => Some(total_danger(segments)),
        VariantOutcome::NoRoute | VariantOutcome::NotRequested => None,
    };

    let mut shown: Vec<ShownVariant> = Vec::new();
    let mut unavailable: Vec<(VariantKind, UnavailableCode)> = Vec::new();

    let entries = [
        (VariantKind::Fastest, outcomes.fastest),
        (VariantKind::Safer, outcomes.safer),
        (VariantKind::Cheapest, outcomes.cheapest),
        (VariantKind::GroundOnly, outcomes.ground_only),
    ];

    for (kind, outcome) in entries {
        if !requested.contains(&kind) {
            unavailable.push((kind, UnavailableCode::NotRequested));
            continue;
        }

        match kind {
            VariantKind::Fastest | VariantKind::Cheapest => {
                if let VariantOutcome::Planned(segments) = outcome {
                    let same_as = find_earlier_duplicate(&shown, &segments);
                    shown.push(ShownVariant {
                        kind,
                        same_as,
                        fully_avoids_danger: None,
                        segments,
                    });
                }
            }
            VariantKind::GroundOnly => match outcome {
                VariantOutcome::Planned(segments) => {
                    let same_as = find_earlier_duplicate(&shown, &segments);
                    shown.push(ShownVariant {
                        kind,
                        same_as,
                        fully_avoids_danger: None,
                        segments,
                    });
                }
                VariantOutcome::NoRoute | VariantOutcome::NotRequested => {
                    unavailable.push((kind, UnavailableCode::UnreachableByGround));
                }
            },
            VariantKind::Safer => {
                let Some(fast_danger) = fastest_danger else {
                    unavailable.push((kind, UnavailableCode::NoSaferRoute));
                    continue;
                };
                let fastest_has_danger = fast_danger.0 > 0.0 || fast_danger.1 > 0;
                if !fastest_has_danger {
                    unavailable.push((kind, UnavailableCode::NoDangerOnFastest));
                    continue;
                }
                match outcome {
                    VariantOutcome::Planned(segments) => {
                        let safer_danger = total_danger(&segments);
                        if is_strictly_safer(safer_danger, fast_danger) {
                            let fully_avoids = safer_danger.0 == 0.0 && safer_danger.1 == 0;
                            let same_as = find_earlier_duplicate(&shown, &segments);
                            shown.push(ShownVariant {
                                kind,
                                same_as,
                                fully_avoids_danger: Some(fully_avoids),
                                segments,
                            });
                        } else {
                            unavailable.push((kind, UnavailableCode::NoSaferRoute));
                        }
                    }
                    VariantOutcome::NoRoute | VariantOutcome::NotRequested => {
                        unavailable.push((kind, UnavailableCode::NoSaferRoute));
                    }
                }
            }
        }
    }

    VariantSelection { shown, unavailable }
}

/// Finds the first earlier shown non-duplicate variant with the exact same edge sequence.
fn find_earlier_duplicate(
    shown: &[ShownVariant],
    segments: &[SegmentRoute],
) -> Option<VariantKind> {
    shown
        .iter()
        .find(|earlier| {
            earlier.same_as.is_none() && same_edge_sequence(&earlier.segments, segments)
        })
        .map(|earlier| earlier.kind)
}
