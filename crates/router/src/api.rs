//! The C5 shapes of `POST /v1/route`: request, response, error body and health report, plus the request
//! parser that reports every problem at once.
//!
//! Every struct serializes in camelCase and writes `null` fields as `null`. Unknown keys of a request are
//! ignored, so validation runs on a [`serde_json::Value`] first and the typed request is deserialized after.

use routedata::danger::Faction;
use routedata::settings::MovementMode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::model::{LegMode, MapPoint, VariantKind};

/// Largest map id accepted in a request.
const MAX_MAP_ID: i128 = (1 << 31) - 1;
/// Largest absolute coordinate accepted in a request, in yards.
const MAX_COORDINATE: f64 = 20_000.0;
/// Longest `requestId`.
const MAX_REQUEST_ID_LEN: usize = 64;

/// A requested stop in frame F; `z` is `null` when the pick had no height.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopInput {
    /// Map of the stop.
    pub map_id: u32,
    /// X in yards.
    pub x: f64,
    /// Y in yards.
    pub y: f64,
    /// Height in yards, `None` when unknown.
    #[serde(default)]
    pub z: Option<f64>,
}

/// Options of a route request; every field is optional.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteOptions {
    /// Requested variants; all four when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variants: Option<Vec<VariantKind>>,
    /// Avoid steep slopes; `false` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avoid_steep: Option<bool>,
    /// Allow the hearthstone; `true` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_hearthstone: Option<bool>,
    /// Densify step in yards, 0 or 2 to 50; 4 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub densify_yd: Option<f64>,
}

/// A faction as the request and the warnings name it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HubFaction {
    /// The Alliance.
    Alliance,
    /// The Horde.
    Horde,
}

impl From<HubFaction> for Faction {
    fn from(faction: HubFaction) -> Faction {
        match faction {
            HubFaction::Alliance => Faction::Alliance,
            HubFaction::Horde => Faction::Horde,
        }
    }
}

/// How the player moves on the ground, as the request names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MovementModeInput {
    /// On foot.
    Walk,
    /// On a 60 percent mount.
    Mount60,
    /// On a 100 percent mount.
    Mount100,
}

impl From<MovementModeInput> for MovementMode {
    fn from(mode: MovementModeInput) -> MovementMode {
        match mode {
            MovementModeInput::Walk => MovementMode::Walk,
            MovementModeInput::Mount60 => MovementMode::Mount60,
            MovementModeInput::Mount100 => MovementMode::Mount100,
        }
    }
}

/// The hearthstone bind of a profile.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindPoint {
    /// Map of the bind.
    pub map_id: u32,
    /// X in yards.
    pub x: f64,
    /// Y in yards.
    pub y: f64,
}

/// The hearthstone part of a profile.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthstoneInput {
    /// Whether the player may use the hearthstone.
    pub enabled: bool,
    /// The innkeeper NPC of the bind, `None` when unknown.
    pub npc_id: Option<u32>,
    /// The bind point, `None` when unknown.
    pub bind: Option<BindPoint>,
}

/// Profile as the router consumes it (inside `POST /v1/route`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterProfile {
    /// Faction of the player.
    pub faction: HubFaction,
    /// Level of the player, 1 to 255.
    pub level: u8,
    /// How the player moves on the ground.
    pub movement_mode: MovementModeInput,
    /// Extra speed in percent, 0 to 100.
    pub speed_bonus_pct: u8,
    /// Taxi nodes the player has not discovered.
    pub locked_taxi_node_ids: Vec<u32>,
    /// The hearthstone settings.
    pub hearthstone: HearthstoneInput,
    /// Whether to warn about hubs of the enemy faction.
    pub enemy_hub_warnings: bool,
}

/// A validated route request of the router (`I1`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterRouteRequestV1 {
    /// Always 1.
    pub version: u8,
    /// Caller chosen id of 1 to 64 printable ASCII characters.
    pub request_id: String,
    /// Two to eight stops.
    pub stops: Vec<StopInput>,
    /// Optional options.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<RouteOptions>,
    /// The profile of the player.
    pub profile: RouterProfile,
}

/// The warning codes of a route.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarningCode {
    /// The route crosses a zone above the player's level.
    HighLevelZone,
    /// The route passes a hub of the enemy faction.
    EnemyHub,
    /// The level of a zone is unknown.
    ZoneLevelUnknown,
    /// A long route was approximated.
    ApproximateLongRoute,
    /// Transport data is missing.
    TransportDataMissing,
    /// Navigation tiles are missing.
    TilesMissing,
    /// The search hit its cap.
    SearchCapped,
    /// The hearthstone bind is missing.
    HearthstoneBindMissing,
    /// The hearthstone bind cannot be reached.
    HearthstoneBindUnreachable,
}

/// Absence codes of a variant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableCode {
    /// No ground route exists.
    UnreachableByGround,
    /// The fastest route has no danger to avoid.
    NoDangerOnFastest,
    /// No safer route exists.
    NoSaferRoute,
    /// The variant was not requested.
    NotRequested,
}

/// A name in the two UI languages.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Names {
    /// English name.
    pub en: String,
    /// Spanish name.
    pub es: String,
}

/// One piece of a leg's line on one map: flat `[x, y, z, x, y, z, ...]`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolylinePiece {
    /// Map of the piece.
    pub map_id: u32,
    /// Flat coordinates.
    pub coords: Vec<f64>,
}

/// How a leg's line was made.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LegGeometry {
    /// A navmesh or flight path.
    Path,
    /// Straight between two stops.
    Straight,
    /// End points only.
    Points,
}

/// One warning on a leg or on the response. Fields that do not apply are `None`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    /// What the warning is about.
    pub code: WarningCode,
    /// First index into the leg's flattened points; `None` for leg-wide or response warnings.
    pub from_index: Option<u32>,
    /// Last index into the leg's flattened points.
    pub to_index: Option<u32>,
    /// Area of the warning.
    pub area_id: Option<u32>,
    /// Name of the area.
    pub area_name: Option<String>,
    /// Minimum level of the zone.
    pub zone_min_level: Option<u32>,
    /// Level of the player.
    pub player_level: Option<u32>,
    /// Whether the player level is an estimate.
    pub level_is_estimated: Option<bool>,
    /// Faction of the hub.
    pub hub_faction: Option<HubFaction>,
    /// Ratio of a gap.
    pub gap_ratio: Option<f64>,
    /// Map of the warning.
    pub map_id: Option<u32>,
}

/// The kinds of route transport.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RouteKind {
    /// A boat.
    Boat,
    /// A zeppelin.
    Zeppelin,
    /// A tram.
    Tram,
    /// A portal.
    Portal,
    /// A crossing between maps.
    Crossing,
}

/// A taxi node of a flight.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlightNode {
    /// Taxi node id.
    pub id: u32,
    /// Name of the node.
    pub name: String,
}

/// An end of a transport route.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteEnd {
    /// Stop key.
    pub key: String,
    /// Names of the stop.
    pub names: Names,
}

/// What carried a transport leg.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TransportRef {
    /// A flight path.
    Flight {
        /// Taxi path ids flown.
        taxi_path_ids: Vec<u32>,
        /// Nodes passed.
        nodes: Vec<FlightNode>,
    },
    /// A scheduled route.
    Route {
        /// Route key.
        key: String,
        /// Kind of the route.
        route_kind: RouteKind,
        /// Names of the route.
        names: Names,
        /// Where it starts.
        from: RouteEnd,
        /// Where it ends.
        to: RouteEnd,
    },
    /// An elevator.
    Elevator {
        /// Elevator link id.
        link_id: u32,
        /// Names of the elevator.
        names: Names,
    },
    /// The hearthstone.
    Hearthstone {
        /// Innkeeper NPC.
        npc_id: u32,
    },
}

/// One leg of a variant.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Leg {
    /// Mode of the leg.
    pub mode: LegMode,
    /// Index of the stop segment (0 is `stops[0]` to `stops[1]`).
    pub segment: u32,
    /// Start of the leg.
    pub from: MapPoint,
    /// End of the leg.
    pub to: MapPoint,
    /// How the line was made.
    pub geometry: LegGeometry,
    /// The line, one piece per map.
    pub polyline3d: Vec<PolylinePiece>,
    /// Travel time in seconds.
    pub duration_sec: f64,
    /// Length in yards.
    pub distance_yd: f64,
    /// Fare in copper.
    pub fare_copper: u64,
    /// Whether the duration is an estimate.
    pub is_estimated: bool,
    /// What carried the leg, `None` for walking.
    pub transport: Option<TransportRef>,
    /// Warnings of the leg.
    pub warnings: Vec<Warning>,
}

/// Totals of a variant: sums of its legs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteSummary {
    /// Travel time in seconds.
    pub duration_sec: f64,
    /// Fare in copper.
    pub fare_copper: u64,
    /// Length in yards.
    pub distance_yd: f64,
    /// Seconds spent in danger.
    pub danger_sec: f64,
    /// Number of dangerous stops.
    pub danger_stops: u32,
    /// Whether any leg is an estimate.
    pub is_estimated: bool,
    /// Distinct warning codes of the legs in first-seen order.
    pub warning_codes: Vec<WarningCode>,
}

/// One route variant. When `same_as` names an earlier identical variant, `legs` is empty.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteVariant {
    /// Kind of the variant.
    pub kind: VariantKind,
    /// The earlier identical variant, if any.
    pub same_as: Option<VariantKind>,
    /// Whether the route fully avoids danger, `None` when not assessed.
    pub fully_avoids_danger: Option<bool>,
    /// Totals.
    pub summary: RouteSummary,
    /// The legs.
    pub legs: Vec<Leg>,
}

/// The stub added when a stop moved more than half a yard.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stub {
    /// The stop as requested.
    pub from: StopInput,
    /// Distance moved in yards.
    pub moved_yd: f64,
}

/// A snapped stop.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteStop {
    /// Index of the stop.
    pub index: u32,
    /// The stop as requested.
    pub input: StopInput,
    /// The stop on walkable ground.
    pub snapped: MapPoint,
    /// Distance moved in yards.
    pub moved_yd: f64,
    /// Set when the stop moved more than 0.5 yd.
    pub stub: Option<Stub>,
    /// True when the input had no height and several levels qualified, or the column scan was cut.
    pub level_guessed: bool,
    /// Other levels that qualified.
    pub alternatives: Vec<MapPoint>,
}

/// The hearthstone bind as the router used it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteHearthstone {
    /// Innkeeper NPC.
    pub npc_id: u32,
    /// The snapped bind.
    pub bind: MapPoint,
    /// True when several levels qualified.
    pub level_guessed: bool,
    /// Other levels that qualified.
    pub alternatives: Vec<MapPoint>,
}

/// The generation of the navigation data of one map.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavGeneration {
    /// The map.
    pub map_id: u32,
    /// Generation id.
    pub generation: String,
}

/// The data generations a response was planned with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Generations {
    /// Generation of the route data.
    pub route_data: String,
    /// Generation of the navigation data per map.
    pub nav: Vec<NavGeneration>,
}

/// A variant that is absent and why.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Unavailable {
    /// The absent variant.
    pub kind: VariantKind,
    /// Why it is absent.
    pub code: UnavailableCode,
}

/// Timing and counters of a plan.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    /// Total milliseconds.
    pub total_ms: f64,
    /// Milliseconds snapping.
    pub snap_ms: f64,
    /// Milliseconds searching.
    pub search_ms: f64,
    /// Milliseconds building legs.
    pub legs_ms: f64,
    /// Terrain tiles loaded.
    pub adts_loaded: u32,
    /// Edge cost evaluations.
    pub edge_evals: u32,
}

/// Response of `POST /api/route`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteResponseV1 {
    /// Always 1.
    pub version: u8,
    /// Echo of the request id.
    pub request_id: String,
    /// Data generations used.
    pub generations: Generations,
    /// The snapped stops.
    pub stops: Vec<RouteStop>,
    /// The hearthstone bind, `None` when it does not apply.
    pub hearthstone: Option<RouteHearthstone>,
    /// The variants.
    pub variants: Vec<RouteVariant>,
    /// Variants that are absent.
    pub unavailable: Vec<Unavailable>,
    /// Warnings of the response.
    pub warnings: Vec<Warning>,
    /// Timing and counters.
    pub timing: Timing,
}

/// Every error of the C5 contract with its HTTP status and fixed message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    /// 400, the request is invalid.
    InvalidRequest,
    /// 400, the version is not supported.
    UnsupportedVersion,
    /// 404, the profile does not exist.
    ProfileNotFound,
    /// 413, the body is too large.
    PayloadTooLarge,
    /// 422, a stop is too far from walkable ground.
    StopUnwalkable,
    /// 422, no route connects the stops.
    Unreachable,
    /// 422, a stop is on a map without navigation data.
    MapNotBaked,
    /// 422, the route needs too many tiles.
    RouteTooLarge,
    /// 503, navigation data is not available yet.
    NavmeshUnavailable,
    /// 503, navigation data does not match the router.
    NavmeshIncompatible,
    /// 503, the router is not reachable.
    RouterUnavailable,
    /// 504, planning took too long.
    RouteTimeout,
    /// 503, route data is not loaded.
    RouteDataUnavailable,
    /// 500, an internal error.
    InternalError,
    /// 404, no such endpoint.
    NotFound,
    /// 405, the method is not allowed.
    MethodNotAllowed,
}

impl ErrorCode {
    /// Every error code.
    pub const ALL: [ErrorCode; 16] = [
        ErrorCode::InvalidRequest,
        ErrorCode::UnsupportedVersion,
        ErrorCode::ProfileNotFound,
        ErrorCode::PayloadTooLarge,
        ErrorCode::StopUnwalkable,
        ErrorCode::Unreachable,
        ErrorCode::MapNotBaked,
        ErrorCode::RouteTooLarge,
        ErrorCode::NavmeshUnavailable,
        ErrorCode::NavmeshIncompatible,
        ErrorCode::RouterUnavailable,
        ErrorCode::RouteTimeout,
        ErrorCode::RouteDataUnavailable,
        ErrorCode::InternalError,
        ErrorCode::NotFound,
        ErrorCode::MethodNotAllowed,
    ];

    /// The `error` string of the body.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::InvalidRequest => "invalid_request",
            ErrorCode::UnsupportedVersion => "unsupported_version",
            ErrorCode::ProfileNotFound => "profile_not_found",
            ErrorCode::PayloadTooLarge => "payload_too_large",
            ErrorCode::StopUnwalkable => "stop_unwalkable",
            ErrorCode::Unreachable => "unreachable",
            ErrorCode::MapNotBaked => "map_not_baked",
            ErrorCode::RouteTooLarge => "route_too_large",
            ErrorCode::NavmeshUnavailable => "navmesh_unavailable",
            ErrorCode::NavmeshIncompatible => "navmesh_incompatible",
            ErrorCode::RouterUnavailable => "router_unavailable",
            ErrorCode::RouteTimeout => "route_timeout",
            ErrorCode::RouteDataUnavailable => "route_data_unavailable",
            ErrorCode::InternalError => "internal_error",
            ErrorCode::NotFound => "not_found",
            ErrorCode::MethodNotAllowed => "method_not_allowed",
        }
    }

    /// Finds the code whose `error` string is `code`, or `None` when there is no such code.
    #[must_use]
    pub fn from_code(code: &str) -> Option<ErrorCode> {
        ErrorCode::ALL
            .into_iter()
            .find(|candidate| candidate.as_str() == code)
    }

    /// The HTTP status of the error.
    #[must_use]
    pub fn status(self) -> u16 {
        match self {
            ErrorCode::InvalidRequest | ErrorCode::UnsupportedVersion => 400,
            ErrorCode::ProfileNotFound | ErrorCode::NotFound => 404,
            ErrorCode::PayloadTooLarge => 413,
            ErrorCode::StopUnwalkable
            | ErrorCode::Unreachable
            | ErrorCode::MapNotBaked
            | ErrorCode::RouteTooLarge => 422,
            ErrorCode::NavmeshUnavailable
            | ErrorCode::NavmeshIncompatible
            | ErrorCode::RouterUnavailable
            | ErrorCode::RouteDataUnavailable => 503,
            ErrorCode::RouteTimeout => 504,
            ErrorCode::InternalError => 500,
            ErrorCode::MethodNotAllowed => 405,
        }
    }

    /// The fixed `message` of the body.
    #[must_use]
    pub fn message(self) -> &'static str {
        match self {
            ErrorCode::InvalidRequest => "The route request is invalid.",
            ErrorCode::UnsupportedVersion => "The route request version is not supported.",
            ErrorCode::ProfileNotFound => "The profile does not exist.",
            ErrorCode::PayloadTooLarge => "The request body is larger than 64 KiB.",
            ErrorCode::StopUnwalkable => "A stop is farther than 40 yards from walkable ground.",
            ErrorCode::Unreachable => "No route connects the stops.",
            ErrorCode::MapNotBaked => "A stop is on a map without navigation data.",
            ErrorCode::RouteTooLarge => {
                "The route needs more navigation tiles than the router can hold."
            }
            ErrorCode::NavmeshUnavailable => "Navigation data for a map is not available yet.",
            ErrorCode::NavmeshIncompatible => {
                "Navigation data for a map does not match the router version."
            }
            ErrorCode::RouterUnavailable => "The router is not reachable.",
            ErrorCode::RouteTimeout => "Route planning took too long.",
            ErrorCode::RouteDataUnavailable => "Route data is not loaded.",
            ErrorCode::InternalError => "Internal error.",
            ErrorCode::NotFound => "No such endpoint.",
            ErrorCode::MethodNotAllowed => "Method not allowed.",
        }
    }
}

/// The error body of the C5 contract (`ErrorBodyV1`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBodyV1 {
    /// Always 1.
    pub version: u8,
    /// Echo of the request id, `None` when the body had no valid one.
    pub request_id: Option<String>,
    /// The error code string.
    pub error: String,
    /// The fixed message of the code.
    pub message: String,
    /// Details; their shape depends on the code.
    pub details: Vec<Value>,
}

/// A failed plan: the C5 error and its details.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
#[error("{} ({})", .body.error, .status)]
pub struct PlanError {
    /// HTTP status.
    pub status: u16,
    /// The body to send.
    pub body: ErrorBodyV1,
}

impl PlanError {
    /// Builds the error of `code` with its status and fixed message.
    /// Errors: none.
    #[must_use]
    pub fn new(code: ErrorCode, request_id: Option<String>, details: Vec<Value>) -> PlanError {
        PlanError {
            status: code.status(),
            body: ErrorBodyV1 {
                version: 1,
                request_id,
                error: code.as_str().to_owned(),
                message: code.message().to_owned(),
                details,
            },
        }
    }
}

/// Map status of `RouterHealthV1`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MapStatus {
    /// Ready.
    Ok,
    /// Still starting.
    Starting,
    /// The index file is missing.
    IndexMissing,
    /// The index file is invalid.
    IndexInvalid,
    /// The bake settings differ from the router's.
    SettingsMismatch,
}

/// Residency mode of the terrain tiles of a map.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Residency {
    /// Tiles are loaded on demand.
    Lazy,
    /// All tiles stay in memory.
    AllResident,
}

/// Overall status of the router.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    /// Still starting.
    Starting,
    /// Ready.
    Ok,
    /// Running with problems.
    Degraded,
}

/// Status of the route data.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteDataStatus {
    /// Loaded.
    Ok,
    /// Not found.
    Missing,
    /// Found but invalid.
    Invalid,
}

/// Route data section of the health report.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteDataHealth {
    /// Status of the route data.
    pub status: RouteDataStatus,
    /// Generation id, `None` when not loaded.
    pub generation: Option<String>,
    /// Build id, `None` when not loaded.
    pub build: Option<String>,
}

/// One map of the health report.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapHealth {
    /// The map.
    pub map_id: u32,
    /// Status of the map.
    pub status: MapStatus,
    /// Generation id, `None` when not loaded.
    pub generation: Option<String>,
    /// Terrain tiles known.
    pub adts_known: u32,
    /// Terrain tiles resident.
    pub adts_resident: u32,
    /// Bytes resident.
    pub resident_bytes: u64,
    /// Residency mode.
    pub residency: Residency,
}

/// The health report of the router (`RouterHealthV1`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterHealthV1 {
    /// Always 1.
    pub version: u8,
    /// Overall status.
    pub status: HealthStatus,
    /// Route data section.
    pub route_data: RouteDataHealth,
    /// One entry per map.
    pub maps: Vec<MapHealth>,
    /// Memory budget of the tile cache in bytes.
    pub tile_budget_bytes: u64,
    /// Elevators whose data is stale.
    pub elevators_stale: u32,
    /// Elevators without a bake.
    pub elevators_unbaked: u32,
    /// Terminals that cannot be used.
    pub terminals_unusable: u32,
}

/// Collects the problems of a request, each as `{ "path": ..., "problem": ... }`.
#[derive(Default)]
struct Problems {
    details: Vec<Value>,
}

impl Problems {
    /// Records one problem at `path`.
    fn add(&mut self, path: &str, problem: &str) {
        self.details
            .push(json!({ "path": path, "problem": problem }));
    }
}

/// Joins a dotted path.
fn join(base: &str, key: &str) -> String {
    if base.is_empty() {
        key.to_owned()
    } else {
        format!("{base}.{key}")
    }
}

/// Reads a JSON integer, `None` for any other value.
fn as_integer(value: &Value) -> Option<i128> {
    value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
}

/// Checks that `value` is an integer in `min..=max`, recording `type` or `range` otherwise.
fn check_integer(value: &Value, path: &str, min: i128, max: i128, problems: &mut Problems) {
    match as_integer(value) {
        None => problems.add(path, "type"),
        Some(number) if number < min || number > max => problems.add(path, "range"),
        Some(_) => {}
    }
}

/// Checks that `value` is a number with an absolute value of at most `limit`, or any number when `limit`
/// is `None`.
fn check_number(value: &Value, path: &str, limit: Option<f64>, problems: &mut Problems) {
    match value.as_f64() {
        None => problems.add(path, "type"),
        Some(number) => {
            let exceeds = limit.is_some_and(|limit| number.abs() > limit);
            if exceeds {
                problems.add(path, "range");
            }
        }
    }
}

/// Reads a required member, recording `required` when it is absent.
fn require<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Problems,
) -> Option<&'a Value> {
    let found = object.get(key);
    if found.is_none() {
        problems.add(&join(base, key), "required");
    }
    found
}

/// Reads a required object member, recording `required` or `type`.
fn require_object<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    base: &str,
    problems: &mut Problems,
) -> Option<&'a Map<String, Value>> {
    let value = require(object, key, base, problems)?;
    let found = value.as_object();
    if found.is_none() {
        problems.add(&join(base, key), "type");
    }
    found
}

/// Checks a boolean member; `required` says whether it must be present.
fn check_bool(
    object: &Map<String, Value>,
    key: &str,
    base: &str,
    required: bool,
    problems: &mut Problems,
) {
    let found = if required {
        require(object, key, base, problems)
    } else {
        object.get(key)
    };
    if found.is_some_and(|value| !value.is_boolean()) {
        problems.add(&join(base, key), "type");
    }
}

/// Checks that a member is one of `allowed` strings, recording `enum` otherwise.
fn check_enum(value: &Value, path: &str, allowed: &[&str], problems: &mut Problems) {
    let is_allowed = value.as_str().is_some_and(|text| allowed.contains(&text));
    if !is_allowed {
        problems.add(path, "enum");
    }
}

/// True when `text` is 1 to 64 printable ASCII characters.
fn is_valid_request_id(text: &str) -> bool {
    let has_valid_length = !text.is_empty() && text.len() <= MAX_REQUEST_ID_LEN;
    let is_printable = text.bytes().all(|byte| (0x20..=0x7e).contains(&byte));
    has_valid_length && is_printable
}

/// Returns the `requestId` when it is a valid string, without recording problems.
fn valid_request_id(root: &Map<String, Value>) -> Option<String> {
    let text = root.get("requestId")?.as_str()?;
    is_valid_request_id(text).then(|| text.to_owned())
}

/// Checks `requestId`.
fn validate_request_id(root: &Map<String, Value>, problems: &mut Problems) {
    let Some(value) = require(root, "requestId", "", problems) else {
        return;
    };
    let Some(text) = value.as_str() else {
        problems.add("requestId", "type");
        return;
    };
    let is_printable = text.bytes().all(|byte| (0x20..=0x7e).contains(&byte));
    if !is_printable {
        problems.add("requestId", "type");
    } else if !is_valid_request_id(text) {
        problems.add("requestId", "length");
    }
}

/// Checks one stop of `stops`.
fn validate_stop(stop: &Value, base: &str, problems: &mut Problems) {
    let Some(object) = stop.as_object() else {
        problems.add(base, "type");
        return;
    };
    check_integer(
        object.get("mapId").unwrap_or(&Value::Null),
        &join(base, "mapId"),
        0,
        MAX_MAP_ID,
        problems,
    );
    for axis in ["x", "y"] {
        check_number(
            object.get(axis).unwrap_or(&Value::Null),
            &join(base, axis),
            Some(MAX_COORDINATE),
            problems,
        );
    }
    if let Some(z) = object.get("z") {
        if !z.is_null() {
            check_number(z, &join(base, "z"), None, problems);
        }
    }
}

/// Checks `stops`.
fn validate_stops(root: &Map<String, Value>, problems: &mut Problems) {
    let Some(value) = require(root, "stops", "", problems) else {
        return;
    };
    let Some(stops) = value.as_array() else {
        problems.add("stops", "type");
        return;
    };
    if stops.len() < 2 || stops.len() > 8 {
        problems.add("stops", "length");
    }
    for (index, stop) in stops.iter().enumerate() {
        validate_stop(stop, &format!("stops.{index}"), problems);
    }
}

/// Checks `options`.
fn validate_options(root: &Map<String, Value>, problems: &mut Problems) {
    let Some(value) = root.get("options") else {
        return;
    };
    let Some(options) = value.as_object() else {
        problems.add("options", "type");
        return;
    };
    if let Some(variants) = options.get("variants") {
        match variants.as_array() {
            None => problems.add("options.variants", "type"),
            Some(items) => {
                if items.is_empty() {
                    problems.add("options.variants", "length");
                }
                for (index, item) in items.iter().enumerate() {
                    let path = format!("options.variants.{index}");
                    let allowed = ["fastest", "safer", "cheapest", "groundOnly"];
                    check_enum(item, &path, &allowed, problems);
                }
            }
        }
    }
    check_bool(options, "avoidSteep", "options", false, problems);
    check_bool(options, "useHearthstone", "options", false, problems);
    if let Some(densify) = options.get("densifyYd") {
        match densify.as_f64() {
            None => problems.add("options.densifyYd", "type"),
            Some(step) => {
                let is_valid = step == 0.0 || (2.0..=50.0).contains(&step);
                if !is_valid {
                    problems.add("options.densifyYd", "range");
                }
            }
        }
    }
}

/// Checks the hearthstone member of the profile.
fn validate_hearthstone(profile: &Map<String, Value>, problems: &mut Problems) {
    let Some(hearthstone) = require_object(profile, "hearthstone", "profile", problems) else {
        return;
    };
    let base = "profile.hearthstone";
    check_bool(hearthstone, "enabled", base, true, problems);
    if let Some(npc) = require(hearthstone, "npcId", base, problems) {
        if !npc.is_null() {
            let path = "profile.hearthstone.npcId";
            check_integer(npc, path, 0, i128::from(u32::MAX), problems);
        }
    }
    let Some(bind) = require(hearthstone, "bind", base, problems) else {
        return;
    };
    if bind.is_null() {
        return;
    }
    let Some(point) = bind.as_object() else {
        problems.add("profile.hearthstone.bind", "type");
        return;
    };
    let bind_base = "profile.hearthstone.bind";
    check_integer(
        point.get("mapId").unwrap_or(&Value::Null),
        &join(bind_base, "mapId"),
        0,
        MAX_MAP_ID,
        problems,
    );
    for axis in ["x", "y"] {
        check_number(
            point.get(axis).unwrap_or(&Value::Null),
            &join(bind_base, axis),
            None,
            problems,
        );
    }
}

/// Checks `profile`.
fn validate_profile(root: &Map<String, Value>, problems: &mut Problems) {
    let Some(profile) = require_object(root, "profile", "", problems) else {
        return;
    };
    if let Some(faction) = require(profile, "faction", "profile", problems) {
        check_enum(faction, "profile.faction", &["alliance", "horde"], problems);
    }
    if let Some(level) = require(profile, "level", "profile", problems) {
        check_integer(level, "profile.level", 1, 255, problems);
    }
    if let Some(mode) = require(profile, "movementMode", "profile", problems) {
        let allowed = ["walk", "mount60", "mount100"];
        check_enum(mode, "profile.movementMode", &allowed, problems);
    }
    if let Some(bonus) = require(profile, "speedBonusPct", "profile", problems) {
        check_integer(bonus, "profile.speedBonusPct", 0, 100, problems);
    }
    if let Some(locked) = require(profile, "lockedTaxiNodeIds", "profile", problems) {
        match locked.as_array() {
            None => problems.add("profile.lockedTaxiNodeIds", "type"),
            Some(ids) => {
                for (index, id) in ids.iter().enumerate() {
                    let path = format!("profile.lockedTaxiNodeIds.{index}");
                    check_integer(id, &path, 1, i128::from(u32::MAX), problems);
                }
            }
        }
    }
    validate_hearthstone(profile, problems);
    check_bool(profile, "enemyHubWarnings", "profile", true, problems);
}

/// The error of a body that is not a JSON object.
fn invalid_body(request_id: Option<String>) -> PlanError {
    PlanError::new(
        ErrorCode::InvalidRequest,
        request_id,
        vec![json!({ "path": "", "problem": "type" })],
    )
}

/// Parses and validates an I1 body.
///
/// Validation runs on a [`serde_json::Value`] so every problem is collected, then the body is deserialized
/// into [`RouterRouteRequestV1`]. Unknown keys are ignored.
///
/// # Errors
///
/// A [`PlanError`] with `unsupported_version` (E2) when `version` is a number other than 1, checked before
/// anything else, or with `invalid_request` (E1) listing every problem in `details` as
/// `{ "path", "problem" }` with problem `required`, `type`, `range`, `length` or `enum`. A body that is not a
/// JSON object gives one detail with an empty path and problem `type`.
pub fn parse_request(bytes: &[u8]) -> Result<RouterRouteRequestV1, PlanError> {
    let Ok(value) = serde_json::from_slice::<Value>(bytes) else {
        return Err(invalid_body(None));
    };
    let Some(root) = value.as_object() else {
        return Err(invalid_body(None));
    };
    let request_id = valid_request_id(root);
    let is_other_version = root
        .get("version")
        .and_then(Value::as_f64)
        .is_some_and(|version| (version - 1.0).abs() > f64::EPSILON);
    if is_other_version {
        return Err(PlanError::new(
            ErrorCode::UnsupportedVersion,
            request_id,
            Vec::new(),
        ));
    }
    let mut problems = Problems::default();
    if let Some(version) = require(root, "version", "", &mut problems) {
        if as_integer(version).is_none() {
            problems.add("version", "type");
        }
    }
    validate_request_id(root, &mut problems);
    validate_stops(root, &mut problems);
    validate_options(root, &mut problems);
    validate_profile(root, &mut problems);
    if !problems.details.is_empty() {
        return Err(PlanError::new(
            ErrorCode::InvalidRequest,
            request_id,
            problems.details,
        ));
    }
    serde_json::from_value::<RouterRouteRequestV1>(value).map_err(|_| invalid_body(request_id))
}
