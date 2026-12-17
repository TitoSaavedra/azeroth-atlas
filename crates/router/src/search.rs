//! Lazy multi-criteria Dijkstra search over the augmented routing graph with edge-evaluation budget.

use std::cell::RefCell;
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet, VecDeque};

use navmesh::{Generation, RegionRule, WorldPoint};
use routedata::data::RouteData;
use serde_json::json;

use crate::api::{ErrorCode, PlanError};
use crate::budget::MAX_EDGE_EVALS;
use crate::clock::{Clock, Deadline};
use crate::cost::{CostModel, DangerKey, RegionKey};
use crate::edgecache::{EdgeCache, EdgeCacheKey, RequestEdgeKey, RequestEdges, RequestNodeKey};
use crate::model::{MapPoint, PlanStats, ResolvedProfile, TerminalId, VariantKind};
use crate::oracle::{
    NavOracle, OracleError, OracleSet, SnappedPoint, UnknownReason, WalkEdge, WalkOutcome,
};
use crate::terminals::TerminalTable;

/// Danger exposure model injected by `router-danger-legs` (or faked in unit tests).
pub trait Exposure {
    /// Seconds of a walk edge spent in known danger.
    fn walk_danger_s(&self, map_id: u32, edge: &WalkEdge) -> f64;

    /// Returns 1 when a transport end point or hearthstone arrival lies in known danger, else 0.
    fn point_danger(&self, map_id: u32, point: [f64; 3]) -> u32;
}

/// Region rules per map for the `safer` variant; returns `None` for maps without a danger mask.
pub trait SaferRegions {
    /// Region rule that blocks danger cells on `map_id`.
    fn blocked(&self, map_id: u32) -> Option<&dyn RegionRule>;

    /// Region rule that penalizes danger cells on `map_id`.
    fn penalty(&self, map_id: u32) -> Option<&dyn RegionRule>;

    /// Hashable danger key identifying the active danger profile.
    fn key(&self) -> DangerKey;
}

/// Request-wide counter tracking walk-edge evaluations against the cap (`MAX_EDGE_EVALS`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EvalBudget {
    used: u32,
    max: u32,
}

impl Default for EvalBudget {
    fn default() -> Self {
        Self::new(MAX_EDGE_EVALS)
    }
}

impl EvalBudget {
    /// Creates a budget capped at `max` walk-edge evaluations.
    #[must_use]
    pub fn new(max: u32) -> Self {
        Self { used: 0, max }
    }

    /// Number of walk-edge evaluations performed so far.
    #[must_use]
    pub fn used(&self) -> u32 {
        self.used
    }

    /// Configured evaluation cap before deferring.
    #[must_use]
    pub fn max(&self) -> u32 {
        self.max
    }

    /// Remaining evaluations before the cap is reached.
    #[must_use]
    pub fn remaining(&self) -> u32 {
        self.max.saturating_sub(self.used)
    }

    /// True when the evaluation cap has been reached or exceeded.
    #[must_use]
    pub fn is_exhausted(&self) -> bool {
        self.used >= self.max
    }

    /// Records one walk-edge evaluation in both this budget and `stats`.
    fn charge(&mut self, stats: &mut PlanStats) {
        self.used = self.used.saturating_add(1);
        stats.edge_evals = stats.edge_evals.saturating_add(1);
    }
}

/// One edge in a planned [`SegmentRoute`].
#[derive(Clone, Debug, PartialEq)]
pub enum RouteEdge {
    /// A navmesh walk edge on `map_id`.
    Walk {
        /// Map id of the walk edge.
        map_id: u32,
        /// Evaluated walk edge.
        edge: WalkEdge,
    },
    /// A taxi flight path.
    Flight {
        /// Taxi path id.
        path_id: u32,
    },
    /// One hop of a curated transport route.
    Ride {
        /// Key of the transport route.
        route_key: String,
        /// Index of the hop inside `route.hops`.
        hop: usize,
    },
    /// Hearthstone cast from the segment's start stop to the bind point.
    Hearth,
}

/// Planned route for one segment (`stops[k]` to `stops[k + 1]`).
#[derive(Clone, Debug, PartialEq)]
pub struct SegmentRoute {
    /// Ordered edges from start to end.
    pub edges: Vec<RouteEdge>,
    /// Total duration in seconds, including transfer times.
    pub duration_s: f64,
    /// Total fare in copper.
    pub fare_copper: u64,
    /// Total seconds spent in known danger.
    pub danger_s: f64,
    /// Number of transport or hearthstone arrivals in known danger.
    pub danger_stops: u32,
    /// True when a deferred walk edge had a lower key than the settled end cost (`search_capped`).
    pub capped: bool,
}

/// Reason a segment search failed to settle its destination.
#[derive(Clone, Debug, PartialEq)]
pub enum SegmentFailure {
    /// Proven unreachable for this profile (E9).
    Unreachable {
        /// Point on the destination map horizontally closest to the segment's end, if any.
        closest: Option<MapPoint>,
        /// Horizontal distance in yards from `closest` to the segment's end, if any.
        gap_yd: Option<f64>,
    },
    /// Planning deadline passed or node pool was exhausted without deciding reachability (E15).
    Timeout,
    /// Required navmesh tiles on `map_id` were unloadable or missing (E12).
    TilesUnavailable {
        /// Map whose tiles were unavailable.
        map_id: u32,
    },
    /// Query exceeded the ADT pin cap (E11).
    TooLarge,
    /// Unexpected internal or navmesh adapter error (E17).
    Internal(String),
}

impl SegmentFailure {
    /// Converts this failure into the C5 [`PlanError`] for `request_id` and `segment`.
    #[must_use]
    pub fn into_plan_error(self, request_id: Option<String>, segment: u32) -> PlanError {
        match self {
            SegmentFailure::Unreachable { closest, gap_yd } => {
                let detail = json!({
                    "segment": segment,
                    "closestApproach": closest,
                    "gapYd": gap_yd,
                });
                PlanError::new(ErrorCode::Unreachable, request_id, vec![detail])
            }
            SegmentFailure::Timeout => PlanError::new(ErrorCode::RouteTimeout, request_id, vec![]),
            SegmentFailure::TilesUnavailable { map_id } => {
                let detail = json!({ "mapId": map_id });
                PlanError::new(ErrorCode::NavmeshUnavailable, request_id, vec![detail])
            }
            SegmentFailure::TooLarge => {
                PlanError::new(ErrorCode::RouteTooLarge, request_id, vec![])
            }
            SegmentFailure::Internal(_) => {
                PlanError::new(ErrorCode::InternalError, request_id, vec![])
            }
        }
    }
}

/// One segment to plan.
#[derive(Clone, Copy, Debug)]
pub struct SegmentRequest<'a> {
    /// Zero-based index of the segment.
    pub index: u32,
    /// Snapped start stop.
    pub from: &'a SnappedPoint,
    /// Snapped end stop.
    pub to: &'a SnappedPoint,
    /// Optional snapped hearthstone bind point applicable to this segment.
    pub hearth: Option<&'a SnappedPoint>,
    /// Variant objective to optimize.
    pub objective: VariantKind,
}

/// Shared immutable and request-scoped inputs for [`search_segment`].
pub struct SearchContext<'a> {
    /// Loaded route-data generation.
    pub data: &'a RouteData,
    /// Per-map terminal tables.
    pub terminals: &'a BTreeMap<u32, TerminalTable>,
    /// Per-map navmesh generations for edge-cache keying.
    pub nav_generations: &'a BTreeMap<u32, Generation>,
    /// Validated request profile.
    pub profile: &'a ResolvedProfile,
    /// Cost model for this request.
    pub cost: &'a CostModel,
    /// Optional per-map danger region rules for `VariantKind::Safer`.
    pub safer_regions: Option<&'a dyn SaferRegions>,
    /// Danger exposure evaluator.
    pub exposure: &'a dyn Exposure,
    /// Cross-request LRU cache for terminal-to-terminal walk edges.
    pub edge_cache: &'a EdgeCache,
    /// Request-scoped cache for walk edges touching a stop or bind point.
    pub request_edges: &'a RefCell<RequestEdges>,
    /// Injected monotonic clock.
    pub clock: &'a dyn Clock,
    /// Request planning deadline.
    pub deadline: Deadline,
}

/// Arrival mode tracked in the search state `(node, arrived_by)` so transfer costs are exact.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum ArrivedBy {
    Walk,
    Flight,
    Ride,
    Hearth,
}

/// Search state in the augmented graph.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct State {
    node: usize,
    arrived: ArrivedBy,
}

/// Full multi-criteria cost accumulated along a path.
#[derive(Clone, Copy, Debug, PartialEq)]
struct SearchCost {
    duration_s: f64,
    fare_copper: u64,
    danger_s: f64,
    danger_stops: u32,
}

impl SearchCost {
    const ZERO: Self = Self {
        duration_s: 0.0,
        fare_copper: 0,
        danger_s: 0.0,
        danger_stops: 0,
    };

    fn add_walk(self, duration_s: f64, danger_s: f64) -> Self {
        Self {
            duration_s: self.duration_s + duration_s,
            fare_copper: self.fare_copper,
            danger_s: self.danger_s + danger_s,
            danger_stops: self.danger_stops,
        }
    }

    fn add_transport(self, duration_s: f64, fare_copper: u64, danger_stops: u32) -> Self {
        Self {
            duration_s: self.duration_s + duration_s,
            fare_copper: self.fare_copper.saturating_add(fare_copper),
            danger_s: self.danger_s,
            danger_stops: self.danger_stops.saturating_add(danger_stops),
        }
    }
}

/// Compares two [`SearchCost`] values under the lexicographic order of `objective`.
fn compare_cost(objective: VariantKind, a: &SearchCost, b: &SearchCost) -> Ordering {
    match objective {
        VariantKind::Fastest | VariantKind::GroundOnly => a.duration_s.total_cmp(&b.duration_s),
        VariantKind::Cheapest => a
            .fare_copper
            .cmp(&b.fare_copper)
            .then_with(|| a.duration_s.total_cmp(&b.duration_s)),
        VariantKind::Safer => a
            .danger_s
            .total_cmp(&b.danger_s)
            .then_with(|| a.danger_stops.cmp(&b.danger_stops))
            .then_with(|| a.duration_s.total_cmp(&b.duration_s)),
    }
}

/// Node in the per-segment augmented graph.
struct GraphNode {
    point: SnappedPoint,
    terminal_id: Option<TerminalId>,
}

impl GraphNode {
    fn request_key(&self) -> RequestNodeKey {
        if let Some(id) = &self.terminal_id {
            RequestNodeKey::Terminal(id.clone())
        } else {
            RequestNodeKey::Point {
                map_id: self.point.map_id,
                x_bits: self.point.point.x.to_bits(),
                y_bits: self.point.point.y.to_bits(),
                z_bits: self.point.point.z.to_bits(),
                handle: self.point.handle,
            }
        }
    }
}

/// Precomputed exact-cost transport edge out of a graph node.
#[derive(Clone)]
struct TransportEdge {
    to: usize,
    arrived_by: ArrivedBy,
    edge: RouteEdge,
    duration_s: f64,
    fare_copper: u64,
    danger_stops: u32,
}

/// Priority-queue entry: either an exact-cost arrival or an unevaluated walk edge with a lower bound.
struct QueueItem {
    objective: VariantKind,
    cost: SearchCost,
    kind: QueueKind,
    seq: u64,
}

enum QueueKind {
    Candidate {
        state: State,
        parent: Option<(State, RouteEdge)>,
    },
    LazyWalk {
        from_state: State,
        to_node: usize,
        transfer_s: f64,
    },
}

impl QueueItem {
    fn is_lazy(&self) -> bool {
        matches!(self.kind, QueueKind::LazyWalk { .. })
    }
}

impl PartialEq for QueueItem {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for QueueItem {}

impl PartialOrd for QueueItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for QueueItem {
    fn cmp(&self, other: &Self) -> Ordering {
        compare_cost(self.objective, &self.cost, &other.cost)
            .then_with(|| self.is_lazy().cmp(&other.is_lazy()))
            .then_with(|| self.seq.cmp(&other.seq))
    }
}

/// Deferred walk edge waiting past `MAX_EDGE_EVALS`.
struct DeferredWalk {
    objective: VariantKind,
    lb_cost: SearchCost,
    from_state: State,
    to_node: usize,
    transfer_s: f64,
    seq: u64,
}

impl PartialEq for DeferredWalk {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for DeferredWalk {}

impl PartialOrd for DeferredWalk {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for DeferredWalk {
    fn cmp(&self, other: &Self) -> Ordering {
        compare_cost(self.objective, &self.lb_cost, &other.lb_cost)
            .then_with(|| self.seq.cmp(&other.seq))
    }
}

/// Settled state record for path reconstruction.
struct SettledRecord {
    cost: SearchCost,
    parent: Option<(State, RouteEdge)>,
}

/// Failure evidence accumulated during a search for the E9 proof table.
#[derive(Default)]
struct FailureTracker {
    unknown_tiles_map: Option<u32>,
    unknown_node_pool: bool,
    closest_candidates: Vec<WorldPoint>,
}

impl FailureTracker {
    fn record_outcome(&mut self, map_id: u32, end_map_id: u32, outcome: &WalkOutcome) {
        match outcome {
            WalkOutcome::Found(_) => {}
            WalkOutcome::Absent { closest } => {
                if map_id == end_map_id {
                    if let Some(pt) = closest {
                        self.closest_candidates.push(*pt);
                    }
                }
            }
            WalkOutcome::Unknown { reason, closest } => {
                if map_id == end_map_id {
                    if let Some(pt) = closest {
                        self.closest_candidates.push(*pt);
                    }
                }
                match reason {
                    UnknownReason::Tiles => {
                        if self.unknown_tiles_map.is_none() {
                            self.unknown_tiles_map = Some(map_id);
                        }
                    }
                    UnknownReason::NodePool => {
                        self.unknown_node_pool = true;
                    }
                }
            }
        }
    }
}

/// Computes transfer time in seconds when transitioning from `from` to `next`.
fn transfer_time_s(ctx: &SearchContext<'_>, from: ArrivedBy, next: ArrivedBy) -> f64 {
    let constants = &ctx.data.snapshot().constants;
    match (from, next) {
        (ArrivedBy::Walk | ArrivedBy::Hearth, ArrivedBy::Walk | ArrivedBy::Hearth) => 0.0,
        (ArrivedBy::Walk | ArrivedBy::Hearth, ArrivedBy::Flight | ArrivedBy::Ride) => {
            constants.board_s.value
        }
        (ArrivedBy::Flight, ArrivedBy::Flight) => constants.flight_connect_s.value,
        (ArrivedBy::Flight, ArrivedBy::Ride)
        | (ArrivedBy::Ride, ArrivedBy::Flight | ArrivedBy::Ride) => {
            constants.alight_s.value + constants.board_s.value
        }
        (ArrivedBy::Flight | ArrivedBy::Ride, ArrivedBy::Walk | ArrivedBy::Hearth) => {
            constants.alight_s.value
        }
    }
}

/// Assembled per-segment augmented graph.
struct SearchGraph {
    nodes: Vec<GraphNode>,
    by_map: BTreeMap<u32, Vec<usize>>,
    transports: Vec<Vec<TransportEdge>>,
}

/// Populates exact-cost hearthstone, flight and curated-ride adjacency lists on `transports`.
fn populate_transports(
    ctx: &SearchContext<'_>,
    nodes: &[GraphNode],
    hearth_node: Option<usize>,
    terminal_index: &HashMap<TerminalId, usize>,
    transports: &mut [Vec<TransportEdge>],
) {
    let snapshot = ctx.data.snapshot();
    let constants = &snapshot.constants;

    if let Some(bind_idx) = hearth_node {
        let bind_pt = &nodes[bind_idx].point;
        let danger_stops = ctx.exposure.point_danger(
            bind_pt.map_id,
            [
                f64::from(bind_pt.point.x),
                f64::from(bind_pt.point.y),
                f64::from(bind_pt.point.z),
            ],
        );
        transports[0].push(TransportEdge {
            to: bind_idx,
            arrived_by: ArrivedBy::Hearth,
            edge: RouteEdge::Hearth,
            duration_s: constants.hearthstone_cast_s.value,
            fare_copper: 0,
            danger_stops,
        });
    }

    for path in &snapshot.taxi_paths {
        let from_id = TerminalId::TaxiNode(path.from);
        let to_id = TerminalId::TaxiNode(path.to);
        let (Some(&from_idx), Some(&to_idx)) =
            (terminal_index.get(&from_id), terminal_index.get(&to_id))
        else {
            continue;
        };
        let to_pt = &nodes[to_idx].point;
        let duration_s = path.length_yd / constants.flight_speed_yd_s.value + path.stop_delay_s;
        let danger_stops = ctx.exposure.point_danger(
            to_pt.map_id,
            [
                f64::from(to_pt.point.x),
                f64::from(to_pt.point.y),
                f64::from(to_pt.point.z),
            ],
        );
        transports[from_idx].push(TransportEdge {
            to: to_idx,
            arrived_by: ArrivedBy::Flight,
            edge: RouteEdge::Flight { path_id: path.id },
            duration_s,
            fare_copper: path.cost_copper,
            danger_stops,
        });
    }

    for route in &snapshot.transport_routes {
        for (hop_idx, hop) in route.hops.iter().enumerate() {
            let from_id = TerminalId::RouteStop {
                route_key: route.key.clone(),
                stop_key: hop.from.clone(),
            };
            let to_id = TerminalId::RouteStop {
                route_key: route.key.clone(),
                stop_key: hop.to.clone(),
            };
            let (Some(&from_idx), Some(&to_idx)) =
                (terminal_index.get(&from_id), terminal_index.get(&to_id))
            else {
                continue;
            };
            let to_pt = &nodes[to_idx].point;
            let danger_stops = ctx.exposure.point_danger(
                to_pt.map_id,
                [
                    f64::from(to_pt.point.x),
                    f64::from(to_pt.point.y),
                    f64::from(to_pt.point.z),
                ],
            );
            transports[from_idx].push(TransportEdge {
                to: to_idx,
                arrived_by: ArrivedBy::Ride,
                edge: RouteEdge::Ride {
                    route_key: route.key.clone(),
                    hop: hop_idx,
                },
                duration_s: hop.wait_s + hop.ride_s,
                fare_copper: route.fare_copper,
                danger_stops,
            });
        }
    }
}

/// Builds the graph nodes, per-map index and exact-cost transport adjacency lists for one segment.
fn build_graph(ctx: &SearchContext<'_>, segment: &SegmentRequest<'_>) -> SearchGraph {
    let mut nodes = vec![
        GraphNode {
            point: segment.from.clone(),
            terminal_id: None,
        },
        GraphNode {
            point: segment.to.clone(),
            terminal_id: None,
        },
    ];
    let allow_transport = segment.objective != VariantKind::GroundOnly;
    let hearth_node = if allow_transport {
        segment.hearth.map(|bind| {
            let idx = nodes.len();
            nodes.push(GraphNode {
                point: bind.clone(),
                terminal_id: None,
            });
            idx
        })
    } else {
        None
    };

    let mut terminal_index: HashMap<TerminalId, usize> = HashMap::new();
    if allow_transport {
        for table in ctx.terminals.values() {
            for terminal in table.usable(ctx.profile) {
                let idx = nodes.len();
                terminal_index.insert(terminal.id.clone(), idx);
                nodes.push(GraphNode {
                    point: terminal.at.clone(),
                    terminal_id: Some(terminal.id.clone()),
                });
            }
        }
    }

    let mut by_map: BTreeMap<u32, Vec<usize>> = BTreeMap::new();
    for (idx, node) in nodes.iter().enumerate() {
        by_map.entry(node.point.map_id).or_default().push(idx);
    }

    let mut transports: Vec<Vec<TransportEdge>> = vec![Vec::new(); nodes.len()];
    if allow_transport {
        populate_transports(ctx, &nodes, hearth_node, &terminal_index, &mut transports);
    }

    SearchGraph {
        nodes,
        by_map,
        transports,
    }
}

/// Checks the cross-request or per-request cache for a single `(from, to, region)` walk edge.
fn lookup_cached_walk(
    ctx: &SearchContext<'_>,
    from: &GraphNode,
    to: &GraphNode,
    region: RegionKey,
) -> Option<WalkOutcome> {
    let map_id = from.point.map_id;
    let cost_key = ctx.cost.key(region);
    if let (Some(from_id), Some(to_id)) = (&from.terminal_id, &to.terminal_id) {
        let nav_gen = ctx.nav_generations.get(&map_id).copied()?;
        let cache_key = EdgeCacheKey {
            map_id,
            nav_generation: nav_gen,
            route_data_generation: ctx.data.generation().to_owned(),
            from: from_id.clone(),
            to: to_id.clone(),
            cost_key,
        };
        ctx.edge_cache.get(&cache_key).map(WalkOutcome::Found)
    } else {
        let req_key = RequestEdgeKey {
            map_id,
            from: from.request_key(),
            to: to.request_key(),
            cost_key,
        };
        ctx.request_edges.borrow().get(&req_key).cloned()
    }
}

/// Stores a walk-edge evaluation into `EdgeCache` (terminal-to-terminal `Found`) or `RequestEdges` (stop/bind).
fn store_cached_walk(
    ctx: &SearchContext<'_>,
    from: &GraphNode,
    to: &GraphNode,
    region: RegionKey,
    outcome: &WalkOutcome,
) {
    let map_id = from.point.map_id;
    let cost_key = ctx.cost.key(region);
    if let (Some(from_id), Some(to_id)) = (&from.terminal_id, &to.terminal_id) {
        if let (WalkOutcome::Found(edge), Some(&nav_gen)) =
            (outcome, ctx.nav_generations.get(&map_id))
        {
            let cache_key = EdgeCacheKey {
                map_id,
                nav_generation: nav_gen,
                route_data_generation: ctx.data.generation().to_owned(),
                from: from_id.clone(),
                to: to_id.clone(),
                cost_key,
            };
            ctx.edge_cache.insert(cache_key, edge.clone());
        }
    } else {
        let req_key = RequestEdgeKey {
            map_id,
            from: from.request_key(),
            to: to.request_key(),
            cost_key,
        };
        ctx.request_edges
            .borrow_mut()
            .insert(req_key, outcome.clone());
    }
}

/// Region key paired with the optional [`RegionRule`] passed to [`NavOracle::walk`].
#[derive(Clone, Copy)]
struct RegionEval<'a> {
    key: RegionKey,
    rule: Option<&'a dyn RegionRule>,
}

/// Evaluates one walk edge with a single region rule, checking caches first.
fn eval_single_walk(
    ctx: &SearchContext<'_>,
    oracle: &mut dyn NavOracle,
    from: &GraphNode,
    to: &GraphNode,
    region: RegionEval<'_>,
    budget: &mut EvalBudget,
    stats: &mut PlanStats,
) -> Result<WalkOutcome, SegmentFailure> {
    if let Some(cached) = lookup_cached_walk(ctx, from, to, region.key) {
        stats.cache_hits = stats.cache_hits.saturating_add(1);
        return Ok(cached);
    }
    if ctx.deadline.passed(ctx.clock) {
        return Err(SegmentFailure::Timeout);
    }
    budget.charge(stats);
    let outcome = oracle
        .walk(&from.point, &to.point, ctx.cost.cost_profile(), region.rule)
        .map_err(|err| match err {
            OracleError::DeadlinePassed => SegmentFailure::Timeout,
            OracleError::PinCapExceeded => SegmentFailure::TooLarge,
            OracleError::Adapter(nav_err) => SegmentFailure::Internal(nav_err.to_string()),
        })?;
    store_cached_walk(ctx, from, to, region.key, &outcome);
    Ok(outcome)
}

/// Evaluates a walk edge according to the variant objective (handling `safer`'s blocked -> penalty fallback).
#[allow(
    clippy::too_many_arguments,
    reason = "evaluation threads context, oracle set, budget, stats, failure tracker and endpoints"
)]
fn evaluate_walk_edge(
    ctx: &SearchContext<'_>,
    oracles: &mut dyn OracleSet,
    nodes: &[GraphNode],
    from_idx: usize,
    to_idx: usize,
    objective: VariantKind,
    end_map_id: u32,
    budget: &mut EvalBudget,
    stats: &mut PlanStats,
    failures: &mut FailureTracker,
) -> Result<WalkOutcome, SegmentFailure> {
    let from = &nodes[from_idx];
    let to = &nodes[to_idx];
    let map_id = from.point.map_id;
    let Some(oracle) = oracles.oracle(map_id) else {
        let outcome = WalkOutcome::Unknown {
            reason: UnknownReason::Tiles,
            closest: None,
        };
        failures.record_outcome(map_id, end_map_id, &outcome);
        return Ok(outcome);
    };

    if objective == VariantKind::Safer {
        if let Some(regions) = ctx.safer_regions {
            let danger_key = regions.key();
            if let Some(blocked_rule) = regions.blocked(map_id) {
                let first = eval_single_walk(
                    ctx,
                    oracle,
                    from,
                    to,
                    RegionEval {
                        key: RegionKey::Blocked(danger_key),
                        rule: Some(blocked_rule),
                    },
                    budget,
                    stats,
                )?;
                if let WalkOutcome::Absent { .. } = &first {
                    failures.record_outcome(map_id, end_map_id, &first);
                    if let Some(penalty_rule) = regions.penalty(map_id) {
                        let second = eval_single_walk(
                            ctx,
                            oracle,
                            from,
                            to,
                            RegionEval {
                                key: RegionKey::Penalty(danger_key),
                                rule: Some(penalty_rule),
                            },
                            budget,
                            stats,
                        )?;
                        failures.record_outcome(map_id, end_map_id, &second);
                        return Ok(second);
                    }
                    return Ok(first);
                }
                failures.record_outcome(map_id, end_map_id, &first);
                return Ok(first);
            }
            if let Some(penalty_rule) = regions.penalty(map_id) {
                let outcome = eval_single_walk(
                    ctx,
                    oracle,
                    from,
                    to,
                    RegionEval {
                        key: RegionKey::Penalty(danger_key),
                        rule: Some(penalty_rule),
                    },
                    budget,
                    stats,
                )?;
                failures.record_outcome(map_id, end_map_id, &outcome);
                return Ok(outcome);
            }
        }
    }

    let outcome = eval_single_walk(
        ctx,
        oracle,
        from,
        to,
        RegionEval {
            key: RegionKey::None,
            rule: None,
        },
        budget,
        stats,
    )?;
    failures.record_outcome(map_id, end_map_id, &outcome);
    Ok(outcome)
}

/// Checks whether a walk edge is already cached (without invoking the oracle) for `objective`.
fn try_cached_walk_for_objective(
    ctx: &SearchContext<'_>,
    from: &GraphNode,
    to: &GraphNode,
    objective: VariantKind,
) -> Option<WalkOutcome> {
    let map_id = from.point.map_id;
    if objective == VariantKind::Safer {
        if let Some(regions) = ctx.safer_regions {
            let danger_key = regions.key();
            if regions.blocked(map_id).is_some() {
                let first = lookup_cached_walk(ctx, from, to, RegionKey::Blocked(danger_key))?;
                if matches!(first, WalkOutcome::Absent { .. }) && regions.penalty(map_id).is_some()
                {
                    return lookup_cached_walk(ctx, from, to, RegionKey::Penalty(danger_key));
                }
                return Some(first);
            }
            if regions.penalty(map_id).is_some() {
                return lookup_cached_walk(ctx, from, to, RegionKey::Penalty(danger_key));
            }
        }
    }
    lookup_cached_walk(ctx, from, to, RegionKey::None)
}

/// Computes the exact search cost of traversing an evaluated `WalkEdge` from `from_cost`.
fn walk_arrival_cost(
    ctx: &SearchContext<'_>,
    from_cost: SearchCost,
    from_pt: WorldPoint,
    to_pt: WorldPoint,
    map_id: u32,
    transfer_s: f64,
    edge: &WalkEdge,
) -> SearchCost {
    let lb = ctx.cost.lower_bound_s(from_pt, to_pt);
    let edge_time = edge.duration_s.max(lb);
    let danger_s = ctx.exposure.walk_danger_s(map_id, edge);
    from_cost.add_walk(transfer_s + edge_time, danger_s)
}

/// Reconstructs the ordered [`RouteEdge`] sequence from settled parent links.
fn reconstruct_edges(settled: &HashMap<State, SettledRecord>, end_state: State) -> Vec<RouteEdge> {
    let mut rev = Vec::new();
    let mut current = end_state;
    while let Some(record) = settled.get(&current) {
        let Some((prev_state, edge)) = &record.parent else {
            break;
        };
        rev.push(edge.clone());
        current = *prev_state;
    }
    rev.reverse();
    rev
}

/// Computes the closest horizontal approach to `end` among all `candidates` on `end.map_id`.
fn compute_closest_approach(
    end: &SnappedPoint,
    candidates: &[WorldPoint],
) -> (Option<MapPoint>, Option<f64>) {
    let mut best: Option<(WorldPoint, f64)> = None;
    for &pt in candidates {
        let dx = f64::from(pt.x) - f64::from(end.point.x);
        let dy = f64::from(pt.y) - f64::from(end.point.y);
        let dist = dx.hypot(dy);
        let is_better = best.is_none_or(|(_, best_dist)| dist < best_dist);
        if is_better {
            best = Some((pt, dist));
        }
    }
    match best {
        Some((pt, dist)) => (
            Some(MapPoint {
                map_id: end.map_id,
                x: f64::from(pt.x),
                y: f64::from(pt.y),
                z: f64::from(pt.z),
            }),
            Some(dist),
        ),
        None => (None, None),
    }
}

/// Checks whether `end_map` is reachable from `start_map` using the graph's transport edges.
///
/// Nodes on the same map are treated as mutually reachable by walking so disconnected cross-map segments
/// fail fast without burning navmesh evaluations.
fn target_map_reachable(
    nodes: &[GraphNode],
    by_map: &BTreeMap<u32, Vec<usize>>,
    transports: &[Vec<TransportEdge>],
    start_map: u32,
    end_map: u32,
) -> bool {
    if start_map == end_map {
        return true;
    }
    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<u32> = VecDeque::new();
    visited.insert(start_map);
    queue.push_back(start_map);
    while let Some(map_id) = queue.pop_front() {
        let Some(map_nodes) = by_map.get(&map_id) else {
            continue;
        };
        for &node_idx in map_nodes {
            for edge in &transports[node_idx] {
                let next_map = nodes[edge.to].point.map_id;
                if next_map == end_map {
                    return true;
                }
                if visited.insert(next_map) {
                    queue.push_back(next_map);
                }
            }
        }
    }
    false
}

/// Runs the lazy multi-criteria Dijkstra search for one segment and variant objective.
///
/// Every walk-edge evaluation charged to `budget` is also added to `stats.edge_evals`, so `PlanStats.edge_evals`
/// tracks the request-wide evaluation count. Cache hits do not consume `budget`.
///
/// # Errors
/// [`SegmentFailure`] according to the E9 proof table (unreachable, timeout, tiles unavailable, route too
/// large or internal adapter error).
#[allow(
    clippy::too_many_lines,
    reason = "single cohesive Dijkstra loop with deferred-edge resumption and E9 proof resolution"
)]
pub fn search_segment(
    ctx: &SearchContext<'_>,
    oracles: &mut dyn OracleSet,
    budget: &mut EvalBudget,
    stats: &mut PlanStats,
    segment: &SegmentRequest<'_>,
) -> Result<SegmentRoute, SegmentFailure> {
    let objective = segment.objective;
    let end_map_id = segment.to.map_id;
    let SearchGraph {
        nodes,
        by_map,
        transports,
    } = build_graph(ctx, segment);

    if !target_map_reachable(
        &nodes,
        &by_map,
        &transports,
        segment.from.map_id,
        end_map_id,
    ) {
        return Err(SegmentFailure::Unreachable {
            closest: None,
            gap_yd: None,
        });
    }

    let mut heap: BinaryHeap<Reverse<QueueItem>> = BinaryHeap::new();
    let mut deferred: BinaryHeap<Reverse<DeferredWalk>> = BinaryHeap::new();
    let mut settled: HashMap<State, SettledRecord> = HashMap::new();
    let mut local_evals: HashMap<(usize, usize), WalkOutcome> = HashMap::new();
    let mut failures = FailureTracker::default();
    let mut seq: u64 = 0;

    let start_state = State {
        node: 0,
        arrived: ArrivedBy::Walk,
    };
    heap.push(Reverse(QueueItem {
        objective,
        cost: SearchCost::ZERO,
        kind: QueueKind::Candidate {
            state: start_state,
            parent: None,
        },
        seq,
    }));
    seq += 1;

    loop {
        while let Some(Reverse(item)) = heap.pop() {
            match item.kind {
                QueueKind::Candidate { state, parent } => {
                    if settled.contains_key(&state) {
                        continue;
                    }
                    let current_cost = item.cost;
                    settled.insert(
                        state,
                        SettledRecord {
                            cost: current_cost,
                            parent,
                        },
                    );
                    if nodes[state.node].point.map_id == end_map_id {
                        failures
                            .closest_candidates
                            .push(nodes[state.node].point.point);
                    }

                    if state.node == 1 {
                        let edges = reconstruct_edges(&settled, state);
                        let capped = deferred.iter().any(|Reverse(def)| {
                            let target_settled = settled
                                .get(&State {
                                    node: def.to_node,
                                    arrived: ArrivedBy::Walk,
                                })
                                .is_some_and(|rec| {
                                    compare_cost(objective, &rec.cost, &def.lb_cost)
                                        != Ordering::Greater
                                });
                            !target_settled
                                && compare_cost(objective, &def.lb_cost, &current_cost)
                                    == Ordering::Less
                        });
                        return Ok(SegmentRoute {
                            edges,
                            duration_s: current_cost.duration_s,
                            fare_copper: current_cost.fare_copper,
                            danger_s: current_cost.danger_s,
                            danger_stops: current_cost.danger_stops,
                            capped,
                        });
                    }

                    for t_edge in &transports[state.node] {
                        let next_state = State {
                            node: t_edge.to,
                            arrived: t_edge.arrived_by,
                        };
                        if settled.contains_key(&next_state) {
                            continue;
                        }
                        let transfer_s = transfer_time_s(ctx, state.arrived, t_edge.arrived_by);
                        let next_cost = current_cost.add_transport(
                            transfer_s + t_edge.duration_s,
                            t_edge.fare_copper,
                            t_edge.danger_stops,
                        );
                        heap.push(Reverse(QueueItem {
                            objective,
                            cost: next_cost,
                            kind: QueueKind::Candidate {
                                state: next_state,
                                parent: Some((state, t_edge.edge.clone())),
                            },
                            seq,
                        }));
                        seq += 1;
                    }

                    let map_id = nodes[state.node].point.map_id;
                    let transfer_s = transfer_time_s(ctx, state.arrived, ArrivedBy::Walk);
                    // In `cheapest` and `safer`, walking out of a walk-reached terminal cannot
                    // beat a direct walk and would otherwise trigger O(N^2) terminal walks.
                    let skip_terminal_walk =
                        matches!(objective, VariantKind::Cheapest | VariantKind::Safer)
                            && state.arrived == ArrivedBy::Walk
                            && nodes[state.node].terminal_id.is_some();
                    if !skip_terminal_walk {
                        if let Some(same_map_nodes) = by_map.get(&map_id) {
                            for &to_node in same_map_nodes {
                                if to_node == state.node {
                                    continue;
                                }
                                let next_state = State {
                                    node: to_node,
                                    arrived: ArrivedBy::Walk,
                                };
                                if settled.contains_key(&next_state) {
                                    continue;
                                }
                                let min_exit_fare = if matches!(
                                    objective,
                                    VariantKind::Cheapest | VariantKind::Safer
                                ) && nodes[to_node].terminal_id.is_some()
                                {
                                    let Some(min_fare) =
                                        transports[to_node].iter().map(|t| t.fare_copper).min()
                                    else {
                                        continue;
                                    };
                                    if objective == VariantKind::Cheapest {
                                        min_fare
                                    } else {
                                        0
                                    }
                                } else {
                                    0
                                };
                                if let Some(outcome) = local_evals.get(&(state.node, to_node)) {
                                    if let WalkOutcome::Found(edge) = outcome {
                                        let next_cost = walk_arrival_cost(
                                            ctx,
                                            current_cost,
                                            nodes[state.node].point.point,
                                            nodes[to_node].point.point,
                                            map_id,
                                            transfer_s,
                                            edge,
                                        );
                                        heap.push(Reverse(QueueItem {
                                            objective,
                                            cost: next_cost,
                                            kind: QueueKind::Candidate {
                                                state: next_state,
                                                parent: Some((
                                                    state,
                                                    RouteEdge::Walk {
                                                        map_id,
                                                        edge: edge.clone(),
                                                    },
                                                )),
                                            },
                                            seq,
                                        }));
                                        seq += 1;
                                    }
                                    continue;
                                }
                                if let Some(cached) = try_cached_walk_for_objective(
                                    ctx,
                                    &nodes[state.node],
                                    &nodes[to_node],
                                    objective,
                                ) {
                                    stats.cache_hits = stats.cache_hits.saturating_add(1);
                                    failures.record_outcome(map_id, end_map_id, &cached);
                                    if let WalkOutcome::Found(edge) = &cached {
                                        let next_cost = walk_arrival_cost(
                                            ctx,
                                            current_cost,
                                            nodes[state.node].point.point,
                                            nodes[to_node].point.point,
                                            map_id,
                                            transfer_s,
                                            edge,
                                        );
                                        heap.push(Reverse(QueueItem {
                                            objective,
                                            cost: next_cost,
                                            kind: QueueKind::Candidate {
                                                state: next_state,
                                                parent: Some((
                                                    state,
                                                    RouteEdge::Walk {
                                                        map_id,
                                                        edge: edge.clone(),
                                                    },
                                                )),
                                            },
                                            seq,
                                        }));
                                        seq += 1;
                                    }
                                    local_evals.insert((state.node, to_node), cached);
                                    continue;
                                }

                                let lb = ctx.cost.lower_bound_s(
                                    nodes[state.node].point.point,
                                    nodes[to_node].point.point,
                                );
                                let mut lb_cost = current_cost.add_walk(transfer_s + lb, 0.0);
                                lb_cost.fare_copper =
                                    lb_cost.fare_copper.saturating_add(min_exit_fare);
                                heap.push(Reverse(QueueItem {
                                    objective,
                                    cost: lb_cost,
                                    kind: QueueKind::LazyWalk {
                                        from_state: state,
                                        to_node,
                                        transfer_s,
                                    },
                                    seq,
                                }));
                                seq += 1;
                            }
                        }
                    }
                }
                QueueKind::LazyWalk {
                    from_state,
                    to_node,
                    transfer_s,
                } => {
                    let next_state = State {
                        node: to_node,
                        arrived: ArrivedBy::Walk,
                    };
                    if settled.contains_key(&next_state) {
                        continue;
                    }
                    let Some(from_rec) = settled.get(&from_state) else {
                        continue;
                    };
                    let from_cost = from_rec.cost;
                    let map_id = nodes[from_state.node].point.map_id;

                    if let Some(outcome) = local_evals.get(&(from_state.node, to_node)) {
                        if let WalkOutcome::Found(edge) = outcome {
                            let next_cost = walk_arrival_cost(
                                ctx,
                                from_cost,
                                nodes[from_state.node].point.point,
                                nodes[to_node].point.point,
                                map_id,
                                transfer_s,
                                edge,
                            );
                            heap.push(Reverse(QueueItem {
                                objective,
                                cost: next_cost,
                                kind: QueueKind::Candidate {
                                    state: next_state,
                                    parent: Some((
                                        from_state,
                                        RouteEdge::Walk {
                                            map_id,
                                            edge: edge.clone(),
                                        },
                                    )),
                                },
                                seq,
                            }));
                            seq += 1;
                        }
                        continue;
                    }

                    if budget.is_exhausted() {
                        stats.edges_deferred = stats.edges_deferred.saturating_add(1);
                        deferred.push(Reverse(DeferredWalk {
                            objective,
                            lb_cost: item.cost,
                            from_state,
                            to_node,
                            transfer_s,
                            seq,
                        }));
                        seq += 1;
                        continue;
                    }

                    let outcome = evaluate_walk_edge(
                        ctx,
                        oracles,
                        &nodes,
                        from_state.node,
                        to_node,
                        objective,
                        end_map_id,
                        budget,
                        stats,
                        &mut failures,
                    )?;
                    if let WalkOutcome::Found(edge) = &outcome {
                        let next_cost = walk_arrival_cost(
                            ctx,
                            from_cost,
                            nodes[from_state.node].point.point,
                            nodes[to_node].point.point,
                            map_id,
                            transfer_s,
                            edge,
                        );
                        heap.push(Reverse(QueueItem {
                            objective,
                            cost: next_cost,
                            kind: QueueKind::Candidate {
                                state: next_state,
                                parent: Some((
                                    from_state,
                                    RouteEdge::Walk {
                                        map_id,
                                        edge: edge.clone(),
                                    },
                                )),
                            },
                            seq,
                        }));
                        seq += 1;
                    }
                    local_evals.insert((from_state.node, to_node), outcome);
                }
            }
        }

        // Queue emptied without settling End: resume deferred edges in key order past the cap.
        let mut resumed = false;
        while let Some(Reverse(def)) = deferred.pop() {
            let next_state = State {
                node: def.to_node,
                arrived: ArrivedBy::Walk,
            };
            if settled.contains_key(&next_state) {
                continue;
            }
            if ctx.deadline.passed(ctx.clock) {
                return Err(SegmentFailure::Timeout);
            }
            let Some(from_rec) = settled.get(&def.from_state) else {
                continue;
            };
            let from_cost = from_rec.cost;
            let map_id = nodes[def.from_state.node].point.map_id;

            let outcome =
                if let Some(existing) = local_evals.get(&(def.from_state.node, def.to_node)) {
                    existing.clone()
                } else {
                    let eval = evaluate_walk_edge(
                        ctx,
                        oracles,
                        &nodes,
                        def.from_state.node,
                        def.to_node,
                        objective,
                        end_map_id,
                        budget,
                        stats,
                        &mut failures,
                    )?;
                    local_evals.insert((def.from_state.node, def.to_node), eval.clone());
                    eval
                };
            if let WalkOutcome::Found(edge) = outcome {
                let next_cost = walk_arrival_cost(
                    ctx,
                    from_cost,
                    nodes[def.from_state.node].point.point,
                    nodes[def.to_node].point.point,
                    map_id,
                    def.transfer_s,
                    &edge,
                );
                heap.push(Reverse(QueueItem {
                    objective,
                    cost: next_cost,
                    kind: QueueKind::Candidate {
                        state: next_state,
                        parent: Some((def.from_state, RouteEdge::Walk { map_id, edge })),
                    },
                    seq,
                }));
                seq += 1;
                resumed = true;
                break;
            }
        }
        if !resumed {
            break;
        }
    }

    if let Some(map_id) = failures.unknown_tiles_map {
        return Err(SegmentFailure::TilesUnavailable { map_id });
    }
    if failures.unknown_node_pool {
        return Err(SegmentFailure::Timeout);
    }
    let (closest, gap_yd) = compute_closest_approach(segment.to, &failures.closest_candidates);
    Err(SegmentFailure::Unreachable { closest, gap_yd })
}
