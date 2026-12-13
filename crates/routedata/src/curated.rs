//! The curated transport file: field table, parser and elevator geometry hash.
//!
//! The file `data/routing/transports.json` is curated by hand and stays local. [`parse`] is the only reader of the
//! file: it validates every field against [`FIELD_RULES`], applies the cross-field rules, and collects every problem
//! instead of stopping at the first. The JSON Schema `docs/schemas/transports.v1.schema.json` encodes the same
//! table; the test `curated_schema_parity` keeps both in sync.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::settings::{ELEVATOR_MAX_HORIZONTAL_YD, ELEVATOR_MIN_RISE_YD};

/// The pattern every key must match: kebab-case, 1 to 64 characters in total.
pub const KEY_PATTERN: &str = "^[a-z0-9]+(-[a-z0-9]+)*$";

/// Value of the `format` field.
pub const FORMAT_NAME: &str = "wowmap-transports";

/// A value that is either measured or an estimate.
#[derive(Debug, Clone, PartialEq)]
pub struct Estimated {
    /// The value.
    pub value: f64,
    /// Whether the value is an estimate.
    pub is_estimated: bool,
}

/// The six constants of the file.
#[derive(Debug, Clone, PartialEq)]
pub struct CuratedConstants {
    /// Flight speed in yards per second.
    pub flight_speed_yd_s: Estimated,
    /// Hearthstone cast time in seconds.
    pub hearthstone_cast_s: Estimated,
    /// Time to board a transport in seconds.
    pub board_s: Estimated,
    /// Time to get off a transport in seconds.
    pub alight_s: Estimated,
    /// Time to connect between two flights in seconds.
    pub flight_connect_s: Estimated,
    /// Time to remount in seconds.
    pub remount_s: Estimated,
}

/// A name in the two supported languages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Names {
    /// English name.
    pub en: String,
    /// Spanish name.
    pub es: String,
}

/// Kind of a transport route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteKind {
    /// A boat.
    Boat,
    /// A zeppelin.
    Zeppelin,
    /// A tram.
    Tram,
    /// A portal.
    Portal,
    /// A crossing on foot or by ferry.
    Crossing,
}

/// Faction that may use a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteFaction {
    /// Alliance only.
    Alliance,
    /// Horde only.
    Horde,
    /// Both factions.
    Neutral,
}

/// One transport route with its stops and hops.
#[derive(Debug, Clone, PartialEq)]
pub struct TransportRoute {
    /// Unique kebab-case key.
    pub key: String,
    /// Kind of route.
    pub kind: RouteKind,
    /// Display names.
    pub names: Names,
    /// Faction that may use the route.
    pub faction: RouteFaction,
    /// Fare in copper.
    pub fare_copper: u64,
    /// Whether the fare is an estimate.
    pub fare_is_estimated: bool,
    /// Minimum character level, if any.
    pub min_level: Option<u8>,
    /// Id of the client taxi path, if the route is one.
    pub taxi_path_id: Option<u32>,
    /// Stops of the route, at least two.
    pub stops: Vec<TransportStop>,
    /// Directed hops between stops, at least one.
    pub hops: Vec<TransportHop>,
}

/// One stop of a route.
#[derive(Debug, Clone, PartialEq)]
pub struct TransportStop {
    /// Key, unique in its route.
    pub key: String,
    /// Display names.
    pub names: Names,
    /// Map id of the stop.
    pub map_id: u32,
    /// Position `[x, y, z]` in the world frame.
    pub at: [f64; 3],
    /// Distance in yards within which a character can board.
    pub board_radius_yd: f64,
}

/// One directed hop between two stops of a route.
#[derive(Debug, Clone, PartialEq)]
pub struct TransportHop {
    /// Key of the departure stop.
    pub from: String,
    /// Key of the arrival stop.
    pub to: String,
    /// Ride time in seconds.
    pub ride_s: Estimated,
    /// Average wait time in seconds.
    pub wait_s: Estimated,
}

/// Where the ends of an elevator come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndsSource {
    /// Taken from collision data.
    Collision,
    /// Measured in the game.
    InGame,
    /// Estimated.
    Estimate,
}

/// One elevator link.
#[derive(Debug, Clone, PartialEq)]
pub struct Elevator {
    /// Stable link id.
    pub link_id: u32,
    /// Unique kebab-case key.
    pub key: String,
    /// Display names.
    pub names: Names,
    /// Map id of the elevator.
    pub map_id: u32,
    /// Bottom end `[x, y, z]`.
    pub bottom: [f64; 3],
    /// Top end `[x, y, z]`.
    pub top: [f64; 3],
    /// Distance in yards within which a character can enter an end.
    pub radius_yd: f64,
    /// Whether the elevator also goes down.
    pub bidirectional: bool,
    /// Ride time in seconds.
    pub ride_s: Estimated,
    /// Average wait time in seconds.
    pub wait_s: Estimated,
    /// Where the ends come from; informational.
    pub ends_source: EndsSource,
}

/// Faction override of a taxi node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeFaction {
    /// Alliance only.
    Alliance,
    /// Horde only.
    Horde,
    /// Both factions.
    Both,
    /// Neither faction.
    None,
}

/// Faction override of one taxi node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaxiNodeFactionOverride {
    /// Taxi node id.
    pub node_id: u32,
    /// Faction to use.
    pub faction: NodeFaction,
}

/// Level range override of one area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AreaLevelOverride {
    /// Area id.
    pub area_id: u32,
    /// Lowest level.
    pub min_level: u8,
    /// Highest level, if bounded.
    pub max_level: Option<u8>,
    /// Whether the range is an estimate.
    pub is_estimated: bool,
}

/// Faction of a hub area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubFaction {
    /// Alliance hub.
    Alliance,
    /// Horde hub.
    Horde,
}

/// Hub faction override of one area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AreaHubOverride {
    /// Area id.
    pub area_id: u32,
    /// Hub faction, or `None` for a neutral area.
    pub hub_faction: Option<HubFaction>,
}

/// The parsed curated file. The `$schema` key is accepted and not stored.
#[derive(Debug, Clone, PartialEq)]
pub struct CuratedFile {
    /// Format version, always 1.
    pub version: u32,
    /// Content revision.
    pub revision: u32,
    /// Client build the file was curated for, if stated.
    pub build: Option<String>,
    /// The six constants.
    pub constants: CuratedConstants,
    /// Transport routes.
    pub routes: Vec<TransportRoute>,
    /// Elevator links.
    pub elevators: Vec<Elevator>,
    /// Link ids that no elevator may use again.
    pub retired_link_ids: Vec<u32>,
    /// Taxi node faction overrides.
    pub taxi_node_faction: Vec<TaxiNodeFactionOverride>,
    /// Area level overrides.
    pub area_levels: Vec<AreaLevelOverride>,
    /// Area hub overrides.
    pub area_hubs: Vec<AreaHubOverride>,
}

/// Kind of problem found in the curated file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CuratedErrorCode {
    /// The bytes are not valid JSON.
    NotJson,
    /// `format` is not `wowmap-transports`.
    UnknownFormat,
    /// `version` is an integer other than 1.
    UnsupportedVersion {
        /// The version found.
        found: u64,
    },
    /// A required field is absent.
    Missing,
    /// A value has the wrong JSON type.
    WrongType,
    /// A number is not finite, or a derived distance overflows.
    NotFinite,
    /// A value is outside its allowed range, enum or length.
    OutOfRange,
    /// A key is not kebab-case of 1 to 64 characters.
    BadKey,
    /// A key or id repeats where it must be unique.
    DuplicateKey,
    /// An elevator `linkId` repeats.
    DuplicateLinkId,
    /// An elevator uses a retired `linkId`.
    RetiredLinkId,
    /// A hop names a stop its route does not have.
    UnknownStop,
    /// A hop starts and ends at the same stop.
    HopToSelf,
    /// A pair of stops has more than one hop.
    DuplicateHop,
    /// A route has fewer than two stops.
    TooFewStops,
    /// A route has no hops.
    NoHops,
    /// The rise of an elevator is below the minimum.
    ElevatorFlat,
    /// The ends of an elevator are too far apart horizontally.
    ElevatorTooFar,
    /// A key the format does not define.
    UnknownField,
}

/// One problem of the curated file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CuratedError {
    /// RFC 6901 JSON Pointer of the offending value (of the missing field when it is absent).
    pub pointer: String,
    /// Kind of problem.
    pub code: CuratedErrorCode,
}

/// Every problem of a curated file, in the order the parser visits the file.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{} curated file problem(s)", .errors.len())]
pub struct CuratedErrors {
    /// The problems, never empty.
    pub errors: Vec<CuratedError>,
}

/// Single-field check of a [`FieldRule`]; cross-field rules are not here.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Check {
    /// A string equal to the value (`UnknownFormat` otherwise).
    ConstStr(&'static str),
    /// A non-negative integer equal to the value (`UnsupportedVersion` otherwise).
    ConstInt(u64),
    /// A string from the list.
    Enum(&'static [&'static str]),
    /// An integer in `min..=max`.
    Int {
        /// Smallest allowed value.
        min: i64,
        /// Largest allowed value.
        max: i64,
    },
    /// A finite number above `min` (or equal when not exclusive) and at most `max`.
    Num {
        /// Lower bound.
        min: f64,
        /// Whether the lower bound itself is rejected.
        min_exclusive: bool,
        /// Upper bound, inclusive.
        max: Option<f64>,
    },
    /// A boolean.
    Bool,
    /// A string of `min_len..=max_len` characters, matching `pattern` when given.
    Str {
        /// Smallest length in characters.
        min_len: u32,
        /// Largest length in characters.
        max_len: u32,
        /// Pattern the string must match; only [`KEY_PATTERN`] exists.
        pattern: Option<&'static str>,
    },
    /// An array `[x, y, z]` of three finite numbers.
    Vec3,
    /// An object whose children are the rows one segment below.
    Object,
    /// An array of at least `min_items` elements; the element rule has the path `<path>/*`.
    Array {
        /// Smallest number of elements.
        min_items: u32,
    },
}

/// One row of the normative field table. `path` is a JSON Pointer with `*` for any array index,
/// e.g. `/routes/*/stops/*/boardRadiusYd`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FieldRule {
    /// Pattern of the field.
    pub path: &'static str,
    /// Whether the field must be present in its parent.
    pub required: bool,
    /// Whether the value may be `null`.
    pub nullable: bool,
    /// The check of the value.
    pub check: Check,
}

const fn req(path: &'static str, check: Check) -> FieldRule {
    FieldRule {
        path,
        required: true,
        nullable: false,
        check,
    }
}

const fn opt(path: &'static str, check: Check) -> FieldRule {
    FieldRule {
        path,
        required: false,
        nullable: false,
        check,
    }
}

const fn nul(path: &'static str, check: Check) -> FieldRule {
    FieldRule {
        path,
        required: true,
        nullable: true,
        check,
    }
}

const KEY: Check = Check::Str {
    min_len: 1,
    max_len: 64,
    pattern: Some(KEY_PATTERN),
};
const NAME: Check = Check::Str {
    min_len: 1,
    max_len: 80,
    pattern: None,
};
const SECONDS: Check = Check::Num {
    min: 0.0,
    min_exclusive: false,
    max: None,
};
const LINK_ID: Check = Check::Int {
    min: 1,
    max: 2_147_483_647,
};
const ID32: Check = Check::Int {
    min: 0,
    max: 4_294_967_295,
};
const LEVEL: Check = Check::Int { min: 1, max: 255 };
const OBJECT: Check = Check::Object;
const NO_ITEMS: Check = Check::Array { min_items: 0 };
const FACTION_OVERRIDE: &[&str] = &["alliance", "horde", "both", "none"];
const HUB_FACTION: &[&str] = &["alliance", "horde"];

/// The normative field table of the curated file. Within one object the rows are in the order the parser visits
/// the fields, which is the order of the errors.
pub const FIELD_RULES: &[FieldRule] = &[
    opt(
        "/$schema",
        Check::Str {
            min_len: 1,
            max_len: 256,
            pattern: None,
        },
    ),
    req("/format", Check::ConstStr(FORMAT_NAME)),
    req("/version", Check::ConstInt(1)),
    req(
        "/revision",
        Check::Int {
            min: 1,
            max: 2_147_483_647,
        },
    ),
    opt(
        "/build",
        Check::Str {
            min_len: 1,
            max_len: 64,
            pattern: None,
        },
    ),
    req("/constants", OBJECT),
    req("/constants/flightSpeedYdS", OBJECT),
    req("/constants/flightSpeedYdS/value", SECONDS),
    req("/constants/flightSpeedYdS/isEstimated", Check::Bool),
    req("/constants/hearthstoneCastS", OBJECT),
    req("/constants/hearthstoneCastS/value", SECONDS),
    req("/constants/hearthstoneCastS/isEstimated", Check::Bool),
    req("/constants/boardS", OBJECT),
    req("/constants/boardS/value", SECONDS),
    req("/constants/boardS/isEstimated", Check::Bool),
    req("/constants/alightS", OBJECT),
    req("/constants/alightS/value", SECONDS),
    req("/constants/alightS/isEstimated", Check::Bool),
    req("/constants/flightConnectS", OBJECT),
    req("/constants/flightConnectS/value", SECONDS),
    req("/constants/flightConnectS/isEstimated", Check::Bool),
    req("/constants/remountS", OBJECT),
    req("/constants/remountS/value", SECONDS),
    req("/constants/remountS/isEstimated", Check::Bool),
    req("/routes", NO_ITEMS),
    req("/routes/*", OBJECT),
    req("/routes/*/key", KEY),
    req(
        "/routes/*/kind",
        Check::Enum(&["boat", "zeppelin", "tram", "portal", "crossing"]),
    ),
    req("/routes/*/names", OBJECT),
    req("/routes/*/names/en", NAME),
    req("/routes/*/names/es", NAME),
    req(
        "/routes/*/faction",
        Check::Enum(&["alliance", "horde", "neutral"]),
    ),
    req("/routes/*/fare", OBJECT),
    req(
        "/routes/*/fare/copper",
        Check::Int {
            min: 0,
            max: i64::MAX,
        },
    ),
    req("/routes/*/fare/isEstimated", Check::Bool),
    nul("/routes/*/minLevel", LEVEL),
    nul("/routes/*/taxiPathId", ID32),
    req("/routes/*/stops", Check::Array { min_items: 2 }),
    req("/routes/*/stops/*", OBJECT),
    req("/routes/*/stops/*/key", KEY),
    req("/routes/*/stops/*/names", OBJECT),
    req("/routes/*/stops/*/names/en", NAME),
    req("/routes/*/stops/*/names/es", NAME),
    req("/routes/*/stops/*/mapId", ID32),
    req("/routes/*/stops/*/at", Check::Vec3),
    req(
        "/routes/*/stops/*/boardRadiusYd",
        Check::Num {
            min: 0.0,
            min_exclusive: true,
            max: Some(40.0),
        },
    ),
    req("/routes/*/hops", Check::Array { min_items: 1 }),
    req("/routes/*/hops/*", OBJECT),
    req("/routes/*/hops/*/from", KEY),
    req("/routes/*/hops/*/to", KEY),
    req("/routes/*/hops/*/rideS", OBJECT),
    req("/routes/*/hops/*/rideS/value", SECONDS),
    req("/routes/*/hops/*/rideS/isEstimated", Check::Bool),
    req("/routes/*/hops/*/waitS", OBJECT),
    req("/routes/*/hops/*/waitS/value", SECONDS),
    req("/routes/*/hops/*/waitS/isEstimated", Check::Bool),
    req("/elevators", NO_ITEMS),
    req("/elevators/*", OBJECT),
    req("/elevators/*/linkId", LINK_ID),
    req("/elevators/*/key", KEY),
    req("/elevators/*/names", OBJECT),
    req("/elevators/*/names/en", NAME),
    req("/elevators/*/names/es", NAME),
    req("/elevators/*/mapId", ID32),
    req("/elevators/*/bottom", Check::Vec3),
    req("/elevators/*/top", Check::Vec3),
    req(
        "/elevators/*/radiusYd",
        Check::Num {
            min: 0.0,
            min_exclusive: true,
            max: Some(10.0),
        },
    ),
    req("/elevators/*/bidirectional", Check::Bool),
    req("/elevators/*/rideS", OBJECT),
    req("/elevators/*/rideS/value", SECONDS),
    req("/elevators/*/rideS/isEstimated", Check::Bool),
    req("/elevators/*/waitS", OBJECT),
    req("/elevators/*/waitS/value", SECONDS),
    req("/elevators/*/waitS/isEstimated", Check::Bool),
    req(
        "/elevators/*/endsSource",
        Check::Enum(&["collision", "in_game", "estimate"]),
    ),
    req("/retiredLinkIds", NO_ITEMS),
    req("/retiredLinkIds/*", LINK_ID),
    req("/taxiNodeFaction", NO_ITEMS),
    req("/taxiNodeFaction/*", OBJECT),
    req("/taxiNodeFaction/*/nodeId", ID32),
    req("/taxiNodeFaction/*/faction", Check::Enum(FACTION_OVERRIDE)),
    req("/areaLevels", NO_ITEMS),
    req("/areaLevels/*", OBJECT),
    req("/areaLevels/*/areaId", ID32),
    req("/areaLevels/*/minLevel", LEVEL),
    nul("/areaLevels/*/maxLevel", LEVEL),
    req("/areaLevels/*/isEstimated", Check::Bool),
    req("/areaHubs", NO_ITEMS),
    req("/areaHubs/*", OBJECT),
    req("/areaHubs/*/areaId", ID32),
    nul("/areaHubs/*/hubFaction", Check::Enum(HUB_FACTION)),
];

/// The synthetic row of the root object; its children are the rows one segment below the empty path.
const ROOT_RULE: FieldRule = FieldRule {
    path: "",
    required: true,
    nullable: false,
    check: Check::Object,
};

/// Returns whether `key` matches [`KEY_PATTERN`].
fn matches_key_pattern(key: &str) -> bool {
    let is_valid_char = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    key.split('-')
        .all(|part| !part.is_empty() && part.chars().all(is_valid_char))
}

/// Escapes a key as one JSON Pointer segment.
fn escape_segment(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

/// Reads an integer of either sign.
fn integer_of(value: &Value) -> Option<i128> {
    if let Some(signed) = value.as_i64() {
        return Some(i128::from(signed));
    }
    value.as_u64().map(i128::from)
}

/// Reads `[x, y, z]` from an array of three numbers.
fn vec3_of(value: Option<&Value>) -> Option<[f64; 3]> {
    let items = value?.as_array()?;
    let [x, y, z] = items.as_slice() else {
        return None;
    };
    Some([x.as_f64()?, y.as_f64()?, z.as_f64()?])
}

/// Tracks the problems and the sets that the cross-record rules need while the file is walked.
struct Validator {
    errors: Vec<CuratedError>,
    retired: BTreeSet<u64>,
    retired_seen: BTreeSet<u64>,
    route_keys: BTreeSet<String>,
    stop_keys: BTreeSet<String>,
    hop_pairs: BTreeSet<(String, String)>,
    elevator_keys: BTreeSet<String>,
    link_ids: BTreeSet<u64>,
    node_ids: BTreeSet<u64>,
    level_area_ids: BTreeSet<u64>,
    hub_area_ids: BTreeSet<u64>,
}

impl Validator {
    fn new(root: &Value) -> Self {
        let retired = root
            .get("retiredLinkIds")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        Self {
            errors: Vec::new(),
            retired,
            retired_seen: BTreeSet::new(),
            route_keys: BTreeSet::new(),
            stop_keys: BTreeSet::new(),
            hop_pairs: BTreeSet::new(),
            elevator_keys: BTreeSet::new(),
            link_ids: BTreeSet::new(),
            node_ids: BTreeSet::new(),
            level_area_ids: BTreeSet::new(),
            hub_area_ids: BTreeSet::new(),
        }
    }

    fn push(&mut self, pointer: &str, code: CuratedErrorCode) {
        self.errors.push(CuratedError {
            pointer: pointer.to_owned(),
            code,
        });
    }

    /// Checks one value against its rule, recursing into objects and arrays.
    fn validate_value(&mut self, rule: &FieldRule, value: &Value, pointer: &str) {
        if value.is_null() && rule.nullable {
            return;
        }
        match rule.check {
            Check::ConstStr(expected) => match value.as_str() {
                None => self.push(pointer, CuratedErrorCode::WrongType),
                Some(found) if found != expected => {
                    self.push(pointer, CuratedErrorCode::UnknownFormat);
                }
                Some(_) => {}
            },
            Check::ConstInt(expected) => match value.as_u64() {
                None => self.push(pointer, CuratedErrorCode::WrongType),
                Some(found) if found != expected => {
                    self.push(pointer, CuratedErrorCode::UnsupportedVersion { found });
                }
                Some(_) => {}
            },
            Check::Enum(allowed) => match value.as_str() {
                None => self.push(pointer, CuratedErrorCode::WrongType),
                Some(found) if !allowed.contains(&found) => {
                    self.push(pointer, CuratedErrorCode::OutOfRange);
                }
                Some(_) => {}
            },
            Check::Int { min, max } => match integer_of(value) {
                None => self.push(pointer, CuratedErrorCode::WrongType),
                Some(found) if found < i128::from(min) || found > i128::from(max) => {
                    self.push(pointer, CuratedErrorCode::OutOfRange);
                }
                Some(_) => {}
            },
            Check::Num {
                min,
                min_exclusive,
                max,
            } => self.validate_number(value, pointer, min, min_exclusive, max),
            Check::Bool => {
                if !value.is_boolean() {
                    self.push(pointer, CuratedErrorCode::WrongType);
                }
            }
            Check::Str {
                min_len,
                max_len,
                pattern,
            } => self.validate_string(value, pointer, min_len, max_len, pattern),
            Check::Vec3 => self.validate_vec3(value, pointer),
            Check::Object => match value.as_object() {
                None => self.push(pointer, CuratedErrorCode::WrongType),
                Some(map) => self.validate_object(rule.path, map, pointer),
            },
            Check::Array { min_items } => self.validate_array(rule, value, pointer, min_items),
        }
    }

    fn validate_number(
        &mut self,
        value: &Value,
        pointer: &str,
        min: f64,
        min_exclusive: bool,
        max: Option<f64>,
    ) {
        let Some(number) = value.as_f64().filter(|_| value.is_number()) else {
            self.push(pointer, CuratedErrorCode::WrongType);
            return;
        };
        if !number.is_finite() {
            self.push(pointer, CuratedErrorCode::NotFinite);
            return;
        }
        let is_below = if min_exclusive {
            number <= min
        } else {
            number < min
        };
        let is_above = max.is_some_and(|limit| number > limit);
        if is_below || is_above {
            self.push(pointer, CuratedErrorCode::OutOfRange);
        }
    }

    fn validate_string(
        &mut self,
        value: &Value,
        pointer: &str,
        min_len: u32,
        max_len: u32,
        pattern: Option<&str>,
    ) {
        let Some(text) = value.as_str() else {
            self.push(pointer, CuratedErrorCode::WrongType);
            return;
        };
        let length = text.chars().count();
        let has_valid_length = length >= min_len as usize && length <= max_len as usize;
        if pattern.is_some() {
            debug_assert_eq!(pattern, Some(KEY_PATTERN));
            if !has_valid_length || !matches_key_pattern(text) {
                self.push(pointer, CuratedErrorCode::BadKey);
            }
        } else if !has_valid_length {
            self.push(pointer, CuratedErrorCode::OutOfRange);
        }
    }

    fn validate_vec3(&mut self, value: &Value, pointer: &str) {
        let Some(items) = value.as_array() else {
            self.push(pointer, CuratedErrorCode::WrongType);
            return;
        };
        if items.len() != 3 {
            self.push(pointer, CuratedErrorCode::OutOfRange);
            return;
        }
        for (index, item) in items.iter().enumerate() {
            let item_pointer = format!("{pointer}/{index}");
            match item.as_f64().filter(|_| item.is_number()) {
                None => self.push(&item_pointer, CuratedErrorCode::WrongType),
                Some(number) if !number.is_finite() => {
                    self.push(&item_pointer, CuratedErrorCode::NotFinite);
                }
                Some(_) => {}
            }
        }
    }

    fn validate_object(&mut self, path: &str, map: &Map<String, Value>, pointer: &str) {
        let prefix = format!("{path}/");
        let mut known: Vec<&str> = Vec::new();
        for rule in FIELD_RULES {
            let Some(name) = rule.path.strip_prefix(prefix.as_str()) else {
                continue;
            };
            if name.contains('/') {
                continue;
            }
            known.push(name);
            let child_pointer = format!("{pointer}/{}", escape_segment(name));
            match map.get(name) {
                None if rule.required => self.push(&child_pointer, CuratedErrorCode::Missing),
                None => {}
                Some(child) => self.validate_value(rule, child, &child_pointer),
            }
        }
        let mut unknown: Vec<&String> = map
            .keys()
            .filter(|key| !known.contains(&key.as_str()))
            .collect();
        unknown.sort();
        for key in unknown {
            let unknown_pointer = format!("{pointer}/{}", escape_segment(key));
            self.push(&unknown_pointer, CuratedErrorCode::UnknownField);
        }
    }

    fn validate_array(&mut self, rule: &FieldRule, value: &Value, pointer: &str, min_items: u32) {
        let Some(items) = value.as_array() else {
            self.push(pointer, CuratedErrorCode::WrongType);
            return;
        };
        if items.len() < min_items as usize {
            let code = match rule.path {
                "/routes/*/stops" => CuratedErrorCode::TooFewStops,
                "/routes/*/hops" => CuratedErrorCode::NoHops,
                _ => CuratedErrorCode::OutOfRange,
            };
            self.push(pointer, code);
        }
        let element_path = format!("{}/*", rule.path);
        let Some(element_rule) = FIELD_RULES
            .iter()
            .find(|candidate| candidate.path == element_path)
        else {
            return;
        };
        for (index, item) in items.iter().enumerate() {
            let item_pointer = format!("{pointer}/{index}");
            if element_rule.path == "/routes/*" {
                self.stop_keys.clear();
                self.hop_pairs.clear();
            }
            self.validate_value(element_rule, item, &item_pointer);
            self.after_element(element_rule.path, item, &item_pointer);
        }
    }

    /// Runs the cross-record rules of one array element, after its own field problems.
    fn after_element(&mut self, path: &str, value: &Value, pointer: &str) {
        match path {
            "/routes/*" => {
                let key = value.get("key").and_then(Value::as_str);
                if key.is_some_and(|key| !self.route_keys.insert(key.to_owned())) {
                    self.push(&format!("{pointer}/key"), CuratedErrorCode::DuplicateKey);
                }
            }
            "/routes/*/stops/*" => {
                let key = value.get("key").and_then(Value::as_str);
                if key.is_some_and(|key| !self.stop_keys.insert(key.to_owned())) {
                    self.push(&format!("{pointer}/key"), CuratedErrorCode::DuplicateKey);
                }
            }
            "/routes/*/hops/*" => self.check_hop(value, pointer),
            "/elevators/*" => self.check_elevator(value, pointer),
            "/retiredLinkIds/*" => {
                if value
                    .as_u64()
                    .is_some_and(|id| !self.retired_seen.insert(id))
                {
                    self.push(pointer, CuratedErrorCode::DuplicateKey);
                }
            }
            "/taxiNodeFaction/*" => {
                let id = value.get("nodeId").and_then(Value::as_u64);
                if id.is_some_and(|id| !self.node_ids.insert(id)) {
                    self.push(&format!("{pointer}/nodeId"), CuratedErrorCode::DuplicateKey);
                }
            }
            "/areaLevels/*" => self.check_area_level(value, pointer),
            "/areaHubs/*" => {
                let id = value.get("areaId").and_then(Value::as_u64);
                if id.is_some_and(|id| !self.hub_area_ids.insert(id)) {
                    self.push(&format!("{pointer}/areaId"), CuratedErrorCode::DuplicateKey);
                }
            }
            _ => {}
        }
    }

    fn check_hop(&mut self, value: &Value, pointer: &str) {
        let from = value.get("from").and_then(Value::as_str);
        let to = value.get("to").and_then(Value::as_str);
        if from.is_some_and(|key| !self.stop_keys.contains(key)) {
            self.push(&format!("{pointer}/from"), CuratedErrorCode::UnknownStop);
        }
        if to.is_some_and(|key| !self.stop_keys.contains(key)) {
            self.push(&format!("{pointer}/to"), CuratedErrorCode::UnknownStop);
        }
        if let (Some(from), Some(to)) = (from, to) {
            if from == to {
                self.push(&format!("{pointer}/to"), CuratedErrorCode::HopToSelf);
            } else if !self.hop_pairs.insert((from.to_owned(), to.to_owned())) {
                self.push(pointer, CuratedErrorCode::DuplicateHop);
            }
        }
    }

    fn check_elevator(&mut self, value: &Value, pointer: &str) {
        if let Some(id) = value.get("linkId").and_then(Value::as_u64) {
            if !self.link_ids.insert(id) {
                self.push(
                    &format!("{pointer}/linkId"),
                    CuratedErrorCode::DuplicateLinkId,
                );
            }
            if self.retired.contains(&id) {
                self.push(
                    &format!("{pointer}/linkId"),
                    CuratedErrorCode::RetiredLinkId,
                );
            }
        }
        let key = value.get("key").and_then(Value::as_str);
        if key.is_some_and(|key| !self.elevator_keys.insert(key.to_owned())) {
            self.push(&format!("{pointer}/key"), CuratedErrorCode::DuplicateKey);
        }
        if let (Some(bottom), Some(top)) = (vec3_of(value.get("bottom")), vec3_of(value.get("top")))
        {
            let rise = top[2] - bottom[2];
            let run = (top[0] - bottom[0]).hypot(top[1] - bottom[1]);
            let top_pointer = format!("{pointer}/top");
            if !rise.is_finite() || !run.is_finite() {
                self.push(&top_pointer, CuratedErrorCode::NotFinite);
                return;
            }
            if rise < ELEVATOR_MIN_RISE_YD {
                self.push(&top_pointer, CuratedErrorCode::ElevatorFlat);
            }
            if run > ELEVATOR_MAX_HORIZONTAL_YD {
                self.push(&top_pointer, CuratedErrorCode::ElevatorTooFar);
            }
        }
    }

    fn check_area_level(&mut self, value: &Value, pointer: &str) {
        let id = value.get("areaId").and_then(Value::as_u64);
        if id.is_some_and(|id| !self.level_area_ids.insert(id)) {
            self.push(&format!("{pointer}/areaId"), CuratedErrorCode::DuplicateKey);
        }
        let min_level = value.get("minLevel").and_then(Value::as_u64);
        let max_level = value.get("maxLevel").and_then(Value::as_u64);
        if let (Some(min_level), Some(max_level)) = (min_level, max_level) {
            if max_level < min_level {
                self.push(&format!("{pointer}/maxLevel"), CuratedErrorCode::OutOfRange);
            }
        }
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_owned)
}

fn id32(value: &Value, key: &str) -> Option<u32> {
    u32::try_from(value.get(key)?.as_u64()?).ok()
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key)?.as_f64()
}

fn flag(value: &Value, key: &str) -> Option<bool> {
    value.get(key)?.as_bool()
}

/// Marks a field that is present but has an unexpected shape.
struct Mismatch;

fn nullable_id32(value: &Value, key: &str) -> Result<Option<u32>, Mismatch> {
    let field = value.get(key).ok_or(Mismatch)?;
    if field.is_null() {
        return Ok(None);
    }
    let id = field.as_u64().and_then(|id| u32::try_from(id).ok());
    id.map(Some).ok_or(Mismatch)
}

fn nullable_level(value: &Value, key: &str) -> Result<Option<u8>, Mismatch> {
    let field = value.get(key).ok_or(Mismatch)?;
    if field.is_null() {
        return Ok(None);
    }
    let level = field.as_u64().and_then(|level| u8::try_from(level).ok());
    level.map(Some).ok_or(Mismatch)
}

fn names_of(value: &Value) -> Option<Names> {
    let names = value.get("names")?;
    Some(Names {
        en: text(names, "en")?,
        es: text(names, "es")?,
    })
}

fn estimated_of(value: &Value, key: &str) -> Option<Estimated> {
    let field = value.get(key)?;
    Some(Estimated {
        value: number(field, "value")?,
        is_estimated: flag(field, "isEstimated")?,
    })
}

fn array_of<'a>(value: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    value.get(key)?.as_array()
}

fn route_kind(name: &str) -> Option<RouteKind> {
    match name {
        "boat" => Some(RouteKind::Boat),
        "zeppelin" => Some(RouteKind::Zeppelin),
        "tram" => Some(RouteKind::Tram),
        "portal" => Some(RouteKind::Portal),
        "crossing" => Some(RouteKind::Crossing),
        _ => None,
    }
}

fn route_faction(name: &str) -> Option<RouteFaction> {
    match name {
        "alliance" => Some(RouteFaction::Alliance),
        "horde" => Some(RouteFaction::Horde),
        "neutral" => Some(RouteFaction::Neutral),
        _ => None,
    }
}

fn ends_source(name: &str) -> Option<EndsSource> {
    match name {
        "collision" => Some(EndsSource::Collision),
        "in_game" => Some(EndsSource::InGame),
        "estimate" => Some(EndsSource::Estimate),
        _ => None,
    }
}

fn node_faction(name: &str) -> Option<NodeFaction> {
    match name {
        "alliance" => Some(NodeFaction::Alliance),
        "horde" => Some(NodeFaction::Horde),
        "both" => Some(NodeFaction::Both),
        "none" => Some(NodeFaction::None),
        _ => None,
    }
}

fn hub_faction(field: &Value) -> Result<Option<HubFaction>, Mismatch> {
    match field.as_str() {
        None if field.is_null() => Ok(None),
        Some("alliance") => Ok(Some(HubFaction::Alliance)),
        Some("horde") => Ok(Some(HubFaction::Horde)),
        _ => Err(Mismatch),
    }
}

fn build_stop(value: &Value) -> Option<TransportStop> {
    Some(TransportStop {
        key: text(value, "key")?,
        names: names_of(value)?,
        map_id: id32(value, "mapId")?,
        at: vec3_of(value.get("at"))?,
        board_radius_yd: number(value, "boardRadiusYd")?,
    })
}

fn build_hop(value: &Value) -> Option<TransportHop> {
    Some(TransportHop {
        from: text(value, "from")?,
        to: text(value, "to")?,
        ride_s: estimated_of(value, "rideS")?,
        wait_s: estimated_of(value, "waitS")?,
    })
}

fn build_route(value: &Value) -> Option<TransportRoute> {
    let fare = value.get("fare")?;
    Some(TransportRoute {
        key: text(value, "key")?,
        kind: route_kind(&text(value, "kind")?)?,
        names: names_of(value)?,
        faction: route_faction(&text(value, "faction")?)?,
        fare_copper: fare.get("copper")?.as_u64()?,
        fare_is_estimated: flag(fare, "isEstimated")?,
        min_level: nullable_level(value, "minLevel").ok()?,
        taxi_path_id: nullable_id32(value, "taxiPathId").ok()?,
        stops: array_of(value, "stops")?
            .iter()
            .map(build_stop)
            .collect::<Option<_>>()?,
        hops: array_of(value, "hops")?
            .iter()
            .map(build_hop)
            .collect::<Option<_>>()?,
    })
}

fn build_elevator(value: &Value) -> Option<Elevator> {
    Some(Elevator {
        link_id: id32(value, "linkId")?,
        key: text(value, "key")?,
        names: names_of(value)?,
        map_id: id32(value, "mapId")?,
        bottom: vec3_of(value.get("bottom"))?,
        top: vec3_of(value.get("top"))?,
        radius_yd: number(value, "radiusYd")?,
        bidirectional: flag(value, "bidirectional")?,
        ride_s: estimated_of(value, "rideS")?,
        wait_s: estimated_of(value, "waitS")?,
        ends_source: ends_source(&text(value, "endsSource")?)?,
    })
}

fn build_constants(value: &Value) -> Option<CuratedConstants> {
    let constants = value.get("constants")?;
    Some(CuratedConstants {
        flight_speed_yd_s: estimated_of(constants, "flightSpeedYdS")?,
        hearthstone_cast_s: estimated_of(constants, "hearthstoneCastS")?,
        board_s: estimated_of(constants, "boardS")?,
        alight_s: estimated_of(constants, "alightS")?,
        flight_connect_s: estimated_of(constants, "flightConnectS")?,
        remount_s: estimated_of(constants, "remountS")?,
    })
}

/// Converts a document that passed validation into typed values. `None` means the validation and this conversion
/// disagree, which [`parse`] reports as one problem instead of panicking.
fn build(root: &Value) -> Option<CuratedFile> {
    let retired_link_ids = array_of(root, "retiredLinkIds")?
        .iter()
        .map(|id| id.as_u64().and_then(|id| u32::try_from(id).ok()))
        .collect::<Option<_>>()?;
    let taxi_node_faction = array_of(root, "taxiNodeFaction")?
        .iter()
        .map(|item| {
            Some(TaxiNodeFactionOverride {
                node_id: id32(item, "nodeId")?,
                faction: node_faction(&text(item, "faction")?)?,
            })
        })
        .collect::<Option<_>>()?;
    let area_levels = array_of(root, "areaLevels")?
        .iter()
        .map(|item| {
            Some(AreaLevelOverride {
                area_id: id32(item, "areaId")?,
                min_level: u8::try_from(item.get("minLevel")?.as_u64()?).ok()?,
                max_level: nullable_level(item, "maxLevel").ok()?,
                is_estimated: flag(item, "isEstimated")?,
            })
        })
        .collect::<Option<_>>()?;
    let area_hubs = array_of(root, "areaHubs")?
        .iter()
        .map(|item| {
            Some(AreaHubOverride {
                area_id: id32(item, "areaId")?,
                hub_faction: hub_faction(item.get("hubFaction")?).ok()?,
            })
        })
        .collect::<Option<_>>()?;
    Some(CuratedFile {
        version: id32(root, "version")?,
        revision: id32(root, "revision")?,
        build: root.get("build").and_then(Value::as_str).map(str::to_owned),
        constants: build_constants(root)?,
        routes: array_of(root, "routes")?
            .iter()
            .map(build_route)
            .collect::<Option<_>>()?,
        elevators: array_of(root, "elevators")?
            .iter()
            .map(build_elevator)
            .collect::<Option<_>>()?,
        retired_link_ids,
        taxi_node_faction,
        area_levels,
        area_hubs,
    })
}

/// Parses and validates the curated file. Every problem is collected, in the order the parser visits the file: at
/// each object the rows of [`FIELD_RULES`] in table order, then unknown keys in ascending byte order; arrays by
/// index; cross-record problems (duplicates, retired ids, unknown hop stops) after the own problems of the later
/// element, at the pointer of the offending field. The same input gives the same list.
///
/// # Errors
/// [`CuratedErrors`] with one [`CuratedError`] per problem, never empty.
pub fn parse(bytes: &[u8]) -> Result<CuratedFile, CuratedErrors> {
    let Ok(root) = serde_json::from_slice::<Value>(bytes) else {
        let errors = vec![CuratedError {
            pointer: String::new(),
            code: CuratedErrorCode::NotJson,
        }];
        return Err(CuratedErrors { errors });
    };
    let mut validator = Validator::new(&root);
    validator.validate_value(&ROOT_RULE, &root, "");
    if !validator.errors.is_empty() {
        return Err(CuratedErrors {
            errors: validator.errors,
        });
    }
    build(&root).ok_or_else(|| CuratedErrors {
        errors: vec![CuratedError {
            pointer: String::new(),
            code: CuratedErrorCode::WrongType,
        }],
    })
}

/// Folds bytes into an FNV-1a 64 hash.
fn fnv1a64(bytes: &[u8]) -> u64 {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    bytes.iter().fold(OFFSET_BASIS, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(PRIME)
    })
}

/// Rounds a coordinate to hundredths of a yard.
#[allow(
    clippy::cast_possible_truncation,
    reason = "the saturating cast of a rounded value is the intended hash input"
)]
fn hundredths(value: f64) -> i64 {
    (value * 100.0).round() as i64
}

/// Returns 16 lowercase hex characters of FNV-1a 64 (offset basis `0xcbf29ce484222325`, prime `0x100000001b3`)
/// over the little-endian bytes, in this order, of: `link_id` (u32), `map_id` (u32), `bottom` x, y, z and `top`
/// x, y, z each as `i64` of `round(v * 100)`, `radius_yd` as `i64` of `round(r * 100)`, `bidirectional` (one byte,
/// 0 or 1). Names, times and `ends_source` are not hashed. Never fails.
#[must_use]
pub fn elevator_geometry_hash(elevator: &Elevator) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(65);
    bytes.extend_from_slice(&elevator.link_id.to_le_bytes());
    bytes.extend_from_slice(&elevator.map_id.to_le_bytes());
    for coordinate in elevator.bottom.iter().chain(elevator.top.iter()) {
        bytes.extend_from_slice(&hundredths(*coordinate).to_le_bytes());
    }
    bytes.extend_from_slice(&hundredths(elevator.radius_yd).to_le_bytes());
    bytes.push(u8::from(elevator.bidirectional));
    let hash = fnv1a64(&bytes);
    format!("{hash:016x}")
}
