//! The pure route planner crate: C5 request/response types, cost model, navmesh oracle seam,
//! terminal tables, lazy multi-criteria search, variant selection and walk-edge cache.
//!
//! The crate does no I/O, starts no thread and reads no clock of its own: time comes from an injected
//! [`Clock`]. Every coordinate is in frame F (the world frame of the map tiles).

pub mod api;
pub mod budget;
pub mod clock;
pub mod cost;
pub mod edgecache;
pub mod model;
pub mod oracle;
pub mod search;
pub mod terminals;
pub mod variants;

pub use api::{MapStatus, PlanError, Residency, parse_request};
pub use clock::{Clock, Deadline};
pub use cost::{
    CostError, CostKey, CostModel, DangerKey, INCLUDE_IMPASSABLE, RegionKey, UsableLink,
};
pub use edgecache::{EdgeCache, EdgeCacheKey, RequestEdgeKey, RequestEdges, RequestNodeKey};
pub use model::{PlanStats, Terminal, TerminalId, TerminalKind};
pub use oracle::{
    Corner, NavOracle, OracleError, OracleSet, SnapInput, SnapResult, SnapRule, SnappedPoint,
    UnknownReason, WalkEdge, WalkOutcome,
};
pub use search::{
    EvalBudget, Exposure, RouteEdge, SaferRegions, SearchContext, SegmentFailure, SegmentRequest,
    SegmentRoute, search_segment,
};
pub use terminals::{TERMINAL_SNAP_RADIUS_YD, TerminalTable};
pub use variants::{
    ShownVariant, VariantOutcome, VariantOutcomes, VariantSelection, select_variants,
};
