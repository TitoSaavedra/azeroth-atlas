//! Model types shared by the planner stages: map points, variant and leg kinds, the resolved request and
//! the counters of one plan.

use std::collections::BTreeSet;

use routedata::curated::RouteFaction;
use routedata::danger::Faction;
use routedata::settings::MovementMode;
use serde::{Deserialize, Serialize};

use crate::api::RouterRouteRequestV1;
use crate::oracle::SnappedPoint;

/// A point in frame F of one map, bias-corrected height (the `MapPointDto`).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MapPoint {
    /// Map the point lies on.
    pub map_id: u32,
    /// X in yards.
    pub x: f64,
    /// Y in yards.
    pub y: f64,
    /// Height in yards.
    pub z: f64,
}

/// The four route variants, ordered as they appear in a response.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VariantKind {
    /// The shortest travel time.
    Fastest,
    /// The route that avoids the most danger.
    Safer,
    /// The lowest fare.
    Cheapest,
    /// A route on the ground only.
    GroundOnly,
}

impl VariantKind {
    /// Every variant in response order.
    pub const ALL: [VariantKind; 4] = [
        VariantKind::Fastest,
        VariantKind::Safer,
        VariantKind::Cheapest,
        VariantKind::GroundOnly,
    ];
}

/// The eleven leg modes of the shared model (M1 to M11).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LegMode {
    /// On foot.
    Walk,
    /// Swimming.
    Swim,
    /// Walking a steep slope.
    Steep,
    /// A flight path.
    Flight,
    /// A boat.
    Boat,
    /// A zeppelin.
    Zeppelin,
    /// A tram.
    Tram,
    /// An elevator.
    Elevator,
    /// A portal.
    Portal,
    /// A crossing between maps.
    Crossing,
    /// The hearthstone.
    Hearthstone,
}

/// The router's checked view of `RouterProfile` after request validation.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedProfile {
    /// Faction of the player.
    pub faction: Faction,
    /// Level of the player, 1 to 255.
    pub level: u8,
    /// How the player moves on the ground.
    pub movement_mode: MovementMode,
    /// Extra speed in percent, 0 to 100.
    pub speed_bonus_pct: u8,
    /// Taxi nodes the player has not discovered.
    pub locked_taxi_node_ids: BTreeSet<u32>,
    /// `None` when the hearthstone is disabled or `options.useHearthstone` is false.
    pub hearthstone: Option<ResolvedHearth>,
    /// Whether to warn about hubs of the enemy faction.
    pub enemy_hub_warnings: bool,
}

/// The hearthstone part of a profile.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedHearth {
    /// The innkeeper NPC of the bind, `None` when the profile has none.
    pub npc_id: Option<u32>,
    /// `(map_id, x, y)` of the bind, `None` when unknown.
    pub bind: Option<(u32, f64, f64)>,
}

/// The options of a request with every default applied.
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedOptions {
    /// Requested variants, without duplicates, in [`VariantKind`] order.
    pub variants: Vec<VariantKind>,
    /// Whether steep slopes are avoided.
    pub avoid_steep: bool,
    /// Whether the hearthstone may be used.
    pub use_hearthstone: bool,
    /// Spacing of the densified line in yards; 0 keeps the raw line.
    pub densify_yd: f64,
}

/// Counters of one plan, for `route.plan`.
#[derive(Clone, Debug, Default)]
pub struct PlanStats {
    /// Variants in the response.
    pub variants_returned: u32,
    /// Edge cost evaluations.
    pub edge_evals: u32,
    /// Edges whose cost was deferred.
    pub edges_deferred: u32,
    /// Edge cache hits.
    pub cache_hits: u32,
    /// Searches repeated with a larger budget.
    pub searches_escalated: u32,
    /// Legs chained as a fallback.
    pub chained_fallbacks: u32,
    /// Terrain tiles loaded.
    pub adts_loaded: u32,
    /// Terrain tiles evicted.
    pub adts_evicted: u32,
    /// Milliseconds spent snapping stops.
    pub snap_ms: f64,
    /// Milliseconds spent searching.
    pub search_ms: f64,
    /// Milliseconds spent building legs.
    pub legs_ms: f64,
    /// Truncated columns observed during XY snaps.
    pub snap_truncations: u32,
    /// Total `NavQuery` instances created during planning.
    pub queries_created: u32,
}

/// Identifier of a transport terminal in the augmented routing graph.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum TerminalId {
    /// A flight-master taxi node.
    TaxiNode(u32),
    /// A stop of a curated transport route.
    RouteStop {
        /// Key of the transport route.
        route_key: String,
        /// Key of the stop within the route.
        stop_key: String,
    },
}

/// Kind and profile-filter metadata of a terminal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TerminalKind {
    /// A taxi node usable when its faction mask includes the player's faction bit.
    TaxiNode {
        /// Bitmask: `0x1` Alliance, `0x2` Horde.
        faction_mask: u8,
    },
    /// A stop of a curated transport route.
    RouteStop {
        /// Faction that may use the route.
        faction: RouteFaction,
        /// Minimum player level required, if any.
        min_level: Option<u8>,
    },
}

/// A snapped transport terminal of one map.
#[derive(Clone, Debug, PartialEq)]
pub struct Terminal {
    /// Unique identifier of the terminal.
    pub id: TerminalId,
    /// Snapped position on the map's navmesh.
    pub at: SnappedPoint,
    /// Kind and profile-filter metadata.
    pub kind: TerminalKind,
    /// True when its snap skipped an unloadable ADT (response warning `tiles_missing` when a route uses it).
    pub tiles_missing: bool,
}

impl ResolvedProfile {
    /// Resolves the profile of an already validated request.
    ///
    /// The hearthstone is `None` when the profile disables it or `options.useHearthstone` is false.
    /// Errors: none, the request was validated by `parse_request`.
    #[must_use]
    pub fn from_request(request: &RouterRouteRequestV1) -> ResolvedProfile {
        let profile = &request.profile;
        let wants_hearthstone = request
            .options
            .as_ref()
            .and_then(|options| options.use_hearthstone)
            .unwrap_or(true);
        let hearthstone = if profile.hearthstone.enabled && wants_hearthstone {
            let bind = profile
                .hearthstone
                .bind
                .as_ref()
                .map(|point| (point.map_id, point.x, point.y));
            Some(ResolvedHearth {
                npc_id: profile.hearthstone.npc_id,
                bind,
            })
        } else {
            None
        };
        ResolvedProfile {
            faction: profile.faction.into(),
            level: profile.level,
            movement_mode: profile.movement_mode.into(),
            speed_bonus_pct: profile.speed_bonus_pct,
            locked_taxi_node_ids: profile.locked_taxi_node_ids.iter().copied().collect(),
            hearthstone,
            enemy_hub_warnings: profile.enemy_hub_warnings,
        }
    }
}

impl ResolvedOptions {
    /// Resolves the options of an already validated request with the defaults of the request rules: all
    /// four variants, steep slopes allowed, hearthstone on, a 4 yard densify step.
    /// Errors: none, the request was validated by `parse_request`.
    #[must_use]
    pub fn from_request(request: &RouterRouteRequestV1) -> ResolvedOptions {
        let options = request.options.as_ref();
        let requested: BTreeSet<VariantKind> = options
            .and_then(|options| options.variants.as_ref())
            .map(|variants| variants.iter().copied().collect())
            .unwrap_or_default();
        let variants = if requested.is_empty() {
            VariantKind::ALL.to_vec()
        } else {
            requested.into_iter().collect()
        };
        ResolvedOptions {
            variants,
            avoid_steep: options
                .and_then(|options| options.avoid_steep)
                .unwrap_or(false),
            use_hearthstone: options
                .and_then(|options| options.use_hearthstone)
                .unwrap_or(true),
            densify_yd: options
                .and_then(|options| options.densify_yd)
                .unwrap_or(4.0),
        }
    }
}
