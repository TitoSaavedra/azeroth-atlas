//! The route snapshot: UTF-8 JSON with camelCase keys, written canonically and read strictly.
//!
//! [`Snapshot::to_canonical_bytes`] is the only writer: keys ascending, arrays sorted as the format table says, no
//! whitespace, numbers rounded to 0.001. [`Snapshot::parse`] is the only reader: it checks types, ranges, sort orders,
//! unique ids and keys and every reference, and collects every problem with its JSON Pointer. The field table lives
//! in `docs/route-data.md`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Number, Value, json};

use crate::curated::{CuratedConstants, Estimated, HubFaction, Names, RouteFaction, RouteKind};
use crate::settings::LevelSource;

/// Value of the `format` field.
pub const FORMAT_NAME: &str = "wowmap-route-snapshot";

/// Version written and accepted.
pub const VERSION: u64 = 1;

/// Where the faction mask of a taxi node comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FactionSource {
    /// The client tables.
    Client,
    /// The curated file.
    Curated,
    /// No source: the node has no faction.
    None,
}

/// Where the hub faction of an area comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HubSource {
    /// The area faction mask.
    FactionMask,
    /// The curated file.
    Curated,
    /// No source: the area is no hub.
    None,
}

/// Units of the taxi costs and delays.
#[derive(Debug, Clone, PartialEq)]
pub struct Units {
    /// Copper per taxi path cost unit.
    pub cost_copper_per_unit: u64,
    /// Seconds per taxi path delay unit.
    pub delay_seconds_per_unit: f64,
    /// Whether the units are verified against the game.
    pub units_verified: bool,
}

/// One taxi node.
#[derive(Debug, Clone, PartialEq)]
pub struct TaxiNode {
    /// Node id.
    pub id: u32,
    /// Map of the node.
    pub map_id: u32,
    /// Display name.
    pub name: String,
    /// World x in yards.
    pub x: f64,
    /// World y in yards.
    pub y: f64,
    /// World z in yards.
    pub z: f64,
    /// Raw client flags.
    pub raw_flags: u32,
    /// Faction mask, 0 to 3.
    pub faction_mask: u8,
    /// Where the mask comes from.
    pub faction_source: FactionSource,
    /// Whether the node lies on a gridded ADT.
    pub on_grid: bool,
}

/// One point of a taxi path.
#[derive(Debug, Clone, PartialEq)]
pub struct TaxiPoint {
    /// Map of the point.
    pub map_id: u32,
    /// World x in yards.
    pub x: f64,
    /// World y in yards.
    pub y: f64,
    /// World z in yards.
    pub z: f64,
    /// Raw client flags.
    pub flags: u32,
    /// Delay at the point in seconds.
    pub delay_s: f64,
}

/// One taxi path between two taxi nodes.
#[derive(Debug, Clone, PartialEq)]
pub struct TaxiPath {
    /// Path id.
    pub id: u32,
    /// Id of the first node.
    pub from: u32,
    /// Id of the last node.
    pub to: u32,
    /// Fare in copper.
    pub cost_copper: u64,
    /// Whether the fare is an estimate.
    pub fare_is_estimated: bool,
    /// Length in yards.
    pub length_yd: f64,
    /// Delay at the stops in seconds.
    pub stop_delay_s: f64,
    /// Whether the delay is an estimate.
    pub delay_is_estimated: bool,
    /// The points of the path, at least two.
    pub points: Vec<TaxiPoint>,
}

/// One area with its level range and hub data.
#[derive(Debug, Clone, PartialEq)]
pub struct Area {
    /// Area id.
    pub id: u32,
    /// Map of the area.
    pub map_id: u32,
    /// Parent area id, 0 for none.
    pub parent_id: u32,
    /// Display name.
    pub name: String,
    /// Faction group mask.
    pub faction_group_mask: u32,
    /// The two client flag words.
    pub flags: [u32; 2],
    /// Lowest level, when known.
    pub min_level: Option<u8>,
    /// Highest level, when known.
    pub max_level: Option<u8>,
    /// Where the level range comes from; `None` writes `"none"`.
    pub level_source: Option<LevelSource>,
    /// Whether the level range is an estimate.
    pub level_is_estimated: bool,
    /// Area the level range was copied from.
    pub level_from_area_id: Option<u32>,
    /// Faction of the hub, when the area is one.
    pub hub_faction: Option<HubFaction>,
    /// Where the hub faction comes from.
    pub hub_source: HubSource,
    /// Area the hub faction was copied from.
    pub hub_from_area_id: Option<u32>,
    /// Whether the area is a sanctuary.
    pub is_sanctuary: bool,
}

/// One stop of a snapshot route.
#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotStop {
    /// Stop key, unique inside its route.
    pub key: String,
    /// Display names.
    pub names: Names,
    /// Map of the stop.
    pub map_id: u32,
    /// World x in yards.
    pub x: f64,
    /// World y in yards.
    pub y: f64,
    /// World z in yards.
    pub z: f64,
    /// Distance in yards within which a traveller can board.
    pub board_radius_yd: f64,
    /// Whether the stop lies on a gridded ADT.
    pub on_grid: bool,
}

/// One hop of a snapshot route.
#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotHop {
    /// Key of the first stop.
    pub from: String,
    /// Key of the last stop.
    pub to: String,
    /// Ride time in seconds.
    pub ride_s: f64,
    /// Whether the ride time is an estimate.
    pub ride_is_estimated: bool,
    /// Wait time in seconds.
    pub wait_s: f64,
    /// Whether the wait time is an estimate.
    pub wait_is_estimated: bool,
}

/// One transport route of the snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotRoute {
    /// Route key.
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
    /// Lowest level that may use the route.
    pub min_level: Option<u8>,
    /// Taxi path the route follows, when it has one.
    pub taxi_path_id: Option<u32>,
    /// The stops.
    pub stops: Vec<SnapshotStop>,
    /// The hops between stops.
    pub hops: Vec<SnapshotHop>,
}

/// One elevator of the snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct ElevatorRecord {
    /// Link id.
    pub link_id: u32,
    /// Elevator key.
    pub key: String,
    /// 16 lowercase hex characters of the geometry hash.
    pub geometry_hash: String,
    /// Display names.
    pub names: Names,
    /// Map of the elevator.
    pub map_id: u32,
    /// Bottom end `[x, y, z]`.
    pub bottom: [f64; 3],
    /// Top end `[x, y, z]`.
    pub top: [f64; 3],
    /// Boarding radius in yards.
    pub radius_yd: f64,
    /// Whether it runs both ways.
    pub bidirectional: bool,
    /// Ride time in seconds.
    pub ride_s: f64,
    /// Whether the ride time is an estimate.
    pub ride_is_estimated: bool,
    /// Wait time in seconds.
    pub wait_s: f64,
    /// Whether the wait time is an estimate.
    pub wait_is_estimated: bool,
}

/// Counts of the snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportSummary {
    /// Taxi nodes.
    pub taxi_nodes: u32,
    /// Taxi nodes without a faction.
    pub taxi_nodes_without_faction: u32,
    /// Taxi paths.
    pub taxi_paths: u32,
    /// Taxi paths dropped.
    pub taxi_paths_dropped: u32,
    /// Areas.
    pub areas: u32,
    /// Encrypted areas.
    pub areas_encrypted: u32,
    /// Areas per level source string.
    pub areas_by_level_source: BTreeMap<String, u32>,
    /// Alliance hubs.
    pub hubs_alliance: u32,
    /// Horde hubs.
    pub hubs_horde: u32,
    /// Transport routes.
    pub transport_routes: u32,
    /// Elevators.
    pub elevators: u32,
    /// ADTs written to a grid.
    pub adts_gridded: u32,
    /// ADTs that could not be read.
    pub adts_unreadable: u32,
}

/// The route snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    /// Client build the data comes from.
    pub build: String,
    /// Version of the curated file.
    pub curated_version: u32,
    /// Revision of the curated file.
    pub curated_revision: u32,
    /// Units of taxi costs and delays.
    pub units: Units,
    /// Curated constants.
    pub constants: CuratedConstants,
    /// Taxi nodes, sorted by id.
    pub taxi_nodes: Vec<TaxiNode>,
    /// Taxi paths, sorted by id.
    pub taxi_paths: Vec<TaxiPath>,
    /// Ids of dropped taxi paths, sorted and unique.
    pub dropped_taxi_path_ids: Vec<u32>,
    /// Areas, sorted by id.
    pub areas: Vec<Area>,
    /// Ids of encrypted areas, sorted and unique.
    pub encrypted_area_ids: Vec<u32>,
    /// Transport routes, sorted by key.
    pub transport_routes: Vec<SnapshotRoute>,
    /// Elevators, sorted by link id.
    pub elevators: Vec<ElevatorRecord>,
    /// Counts.
    pub summary: ImportSummary,
}

/// Kind of problem found in a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotErrorCode {
    /// The bytes are not valid JSON.
    NotJson,
    /// `format` is not `wowmap-route-snapshot`.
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
    /// A value is outside its range, enum or length.
    OutOfRange,
    /// An array is not sorted by its key.
    Unsorted,
    /// An id or key repeats where it must be unique.
    Duplicate,
    /// A reference names a record the snapshot does not have.
    UnknownReference,
    /// A key the format does not define.
    UnknownField,
}

/// One problem of a snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotError {
    /// RFC 6901 JSON Pointer of the offending value (of the missing field when it is absent).
    pub pointer: String,
    /// Kind of problem.
    pub code: SnapshotErrorCode,
}

/// Every problem of a snapshot, in the order the parser visits it.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{} snapshot problem(s)", .errors.len())]
pub struct SnapshotErrors {
    /// The problems, never empty.
    pub errors: Vec<SnapshotError>,
}

const FACTION_SOURCES: [(&str, FactionSource); 3] = [
    ("client", FactionSource::Client),
    ("curated", FactionSource::Curated),
    ("none", FactionSource::None),
];

const HUB_SOURCES: [(&str, HubSource); 3] = [
    ("faction_mask", HubSource::FactionMask),
    ("curated", HubSource::Curated),
    ("none", HubSource::None),
];

const ROUTE_KINDS: [(&str, RouteKind); 5] = [
    ("boat", RouteKind::Boat),
    ("zeppelin", RouteKind::Zeppelin),
    ("tram", RouteKind::Tram),
    ("portal", RouteKind::Portal),
    ("crossing", RouteKind::Crossing),
];

const ROUTE_FACTIONS: [(&str, RouteFaction); 3] = [
    ("alliance", RouteFaction::Alliance),
    ("horde", RouteFaction::Horde),
    ("neutral", RouteFaction::Neutral),
];

const HUB_FACTIONS: [(&str, HubFaction); 2] = [
    ("alliance", HubFaction::Alliance),
    ("horde", HubFaction::Horde),
];

const LEVEL_SOURCES: [(&str, Option<LevelSource>); 6] = [
    ("curated", Some(LevelSource::Curated)),
    ("content_tuning_area", Some(LevelSource::ContentTuningArea)),
    (
        "content_tuning_uimap",
        Some(LevelSource::ContentTuningUiMap),
    ),
    ("exploration_level", Some(LevelSource::ExplorationLevel)),
    ("questie_npcs", Some(LevelSource::QuestieNpcs)),
    ("none", None),
];

/// Returns the string a value has in a table; the table covers every variant.
fn name_in<T: PartialEq + Copy>(table: &[(&'static str, T)], value: T) -> &'static str {
    table
        .iter()
        .find(|(_, candidate)| *candidate == value)
        .map_or("none", |(name, _)| name)
}

/// Rounds to 0.001 and makes a JSON number; `-0.0` and a value that is not finite give `0`.
fn num(value: f64) -> Value {
    let rounded = (value * 1000.0).round() / 1000.0;
    let normal = if rounded == 0.0 { 0.0 } else { rounded };
    Number::from_f64(normal).map_or_else(|| Value::from(0), Value::Number)
}

fn names_json(names: &Names) -> Value {
    json!({ "en": names.en, "es": names.es })
}

fn estimated_json(estimated: &Estimated) -> Value {
    json!({ "value": num(estimated.value), "isEstimated": estimated.is_estimated })
}

fn node_json(node: &TaxiNode) -> Value {
    json!({
        "id": node.id, "mapId": node.map_id, "name": node.name,
        "x": num(node.x), "y": num(node.y), "z": num(node.z),
        "rawFlags": node.raw_flags, "factionMask": node.faction_mask,
        "factionSource": name_in(&FACTION_SOURCES, node.faction_source), "onGrid": node.on_grid,
    })
}

fn point_json(point: &TaxiPoint) -> Value {
    json!([
        point.map_id,
        num(point.x),
        num(point.y),
        num(point.z),
        point.flags,
        num(point.delay_s)
    ])
}

fn path_json(path: &TaxiPath) -> Value {
    let points: Vec<Value> = path.points.iter().map(point_json).collect();
    json!({
        "id": path.id, "from": path.from, "to": path.to,
        "costCopper": path.cost_copper, "fareIsEstimated": path.fare_is_estimated,
        "lengthYd": num(path.length_yd), "stopDelayS": num(path.stop_delay_s),
        "delayIsEstimated": path.delay_is_estimated, "points": points,
    })
}

fn area_json(area: &Area) -> Value {
    json!({
        "id": area.id, "mapId": area.map_id, "parentId": area.parent_id, "name": area.name,
        "factionGroupMask": area.faction_group_mask, "flags": area.flags,
        "minLevel": area.min_level, "maxLevel": area.max_level,
        "levelSource": name_in(&LEVEL_SOURCES, area.level_source),
        "levelIsEstimated": area.level_is_estimated, "levelFromAreaId": area.level_from_area_id,
        "hubFaction": area.hub_faction.map(|faction| name_in(&HUB_FACTIONS, faction)),
        "hubSource": name_in(&HUB_SOURCES, area.hub_source),
        "hubFromAreaId": area.hub_from_area_id, "isSanctuary": area.is_sanctuary,
    })
}

fn stop_json(stop: &SnapshotStop) -> Value {
    json!({
        "key": stop.key, "names": names_json(&stop.names), "mapId": stop.map_id,
        "x": num(stop.x), "y": num(stop.y), "z": num(stop.z),
        "boardRadiusYd": num(stop.board_radius_yd), "onGrid": stop.on_grid,
    })
}

fn hop_json(hop: &SnapshotHop) -> Value {
    json!({
        "from": hop.from, "to": hop.to,
        "rideS": num(hop.ride_s), "rideIsEstimated": hop.ride_is_estimated,
        "waitS": num(hop.wait_s), "waitIsEstimated": hop.wait_is_estimated,
    })
}

fn route_json(route: &SnapshotRoute) -> Value {
    let stops: Vec<Value> = route.stops.iter().map(stop_json).collect();
    let hops: Vec<Value> = route.hops.iter().map(hop_json).collect();
    json!({
        "key": route.key, "kind": name_in(&ROUTE_KINDS, route.kind),
        "names": names_json(&route.names), "faction": name_in(&ROUTE_FACTIONS, route.faction),
        "fareCopper": route.fare_copper, "fareIsEstimated": route.fare_is_estimated,
        "minLevel": route.min_level, "taxiPathId": route.taxi_path_id,
        "stops": stops, "hops": hops,
    })
}

fn elevator_json(elevator: &ElevatorRecord) -> Value {
    let vector = |point: &[f64; 3]| json!([num(point[0]), num(point[1]), num(point[2])]);
    json!({
        "linkId": elevator.link_id, "key": elevator.key, "geometryHash": elevator.geometry_hash,
        "names": names_json(&elevator.names), "mapId": elevator.map_id,
        "bottom": vector(&elevator.bottom), "top": vector(&elevator.top),
        "radiusYd": num(elevator.radius_yd), "bidirectional": elevator.bidirectional,
        "rideS": num(elevator.ride_s), "rideIsEstimated": elevator.ride_is_estimated,
        "waitS": num(elevator.wait_s), "waitIsEstimated": elevator.wait_is_estimated,
    })
}

fn summary_json(summary: &ImportSummary) -> Value {
    json!({
        "taxiNodes": summary.taxi_nodes, "taxiNodesWithoutFaction": summary.taxi_nodes_without_faction,
        "taxiPaths": summary.taxi_paths, "taxiPathsDropped": summary.taxi_paths_dropped,
        "areas": summary.areas, "areasEncrypted": summary.areas_encrypted,
        "areasByLevelSource": summary.areas_by_level_source,
        "hubsAlliance": summary.hubs_alliance, "hubsHorde": summary.hubs_horde,
        "transportRoutes": summary.transport_routes, "elevators": summary.elevators,
        "adtsGridded": summary.adts_gridded, "adtsUnreadable": summary.adts_unreadable,
    })
}

/// Returns the records sorted by a key, in a new vector.
fn sorted_by<T, K: Ord>(items: &[T], key: impl Fn(&T) -> K) -> Vec<&T> {
    let mut refs: Vec<&T> = items.iter().collect();
    refs.sort_by_key(|item| key(item));
    refs
}

impl Snapshot {
    /// Returns the canonical bytes: UTF-8 JSON with keys in ascending byte order, no whitespace and no trailing
    /// newline. Every array that the format sorts (`taxiNodes`, `taxiPaths` and `areas` by id, `transportRoutes` by
    /// key, `elevators` by link id, the two id lists) is sorted first, so equal content gives equal bytes. Numbers
    /// that are not whole are rounded to 0.001 (coordinates, lengths and times); a value that is not finite writes
    /// `0`. A `None` level source writes `"none"`.
    #[must_use]
    pub fn to_canonical_bytes(&self) -> Vec<u8> {
        let nodes: Vec<Value> = sorted_by(&self.taxi_nodes, |node| node.id)
            .into_iter()
            .map(node_json)
            .collect();
        let paths: Vec<Value> = sorted_by(&self.taxi_paths, |path| path.id)
            .into_iter()
            .map(path_json)
            .collect();
        let areas: Vec<Value> = sorted_by(&self.areas, |area| area.id)
            .into_iter()
            .map(area_json)
            .collect();
        let routes: Vec<Value> = sorted_by(&self.transport_routes, |route| route.key.clone())
            .into_iter()
            .map(route_json)
            .collect();
        let elevators: Vec<Value> = sorted_by(&self.elevators, |elevator| elevator.link_id)
            .into_iter()
            .map(elevator_json)
            .collect();
        let mut dropped = self.dropped_taxi_path_ids.clone();
        dropped.sort_unstable();
        let mut encrypted = self.encrypted_area_ids.clone();
        encrypted.sort_unstable();
        let constants = &self.constants;
        let document = json!({
            "format": FORMAT_NAME,
            "version": VERSION,
            "build": self.build,
            "curatedVersion": self.curated_version,
            "curatedRevision": self.curated_revision,
            "units": {
                "costCopperPerUnit": self.units.cost_copper_per_unit,
                "delaySecondsPerUnit": num(self.units.delay_seconds_per_unit),
                "unitsVerified": self.units.units_verified,
            },
            "constants": {
                "flightSpeedYdS": estimated_json(&constants.flight_speed_yd_s),
                "hearthstoneCastS": estimated_json(&constants.hearthstone_cast_s),
                "boardS": estimated_json(&constants.board_s),
                "alightS": estimated_json(&constants.alight_s),
                "flightConnectS": estimated_json(&constants.flight_connect_s),
                "remountS": estimated_json(&constants.remount_s),
            },
            "taxiNodes": nodes,
            "taxiPaths": paths,
            "droppedTaxiPathIds": dropped,
            "areas": areas,
            "encryptedAreaIds": encrypted,
            "transportRoutes": routes,
            "elevators": elevators,
            "summary": summary_json(&self.summary),
        });
        serde_json::to_vec(&document).unwrap_or_default()
    }

    /// Reads a snapshot strictly: format, version, types, ranges, sort orders (ascending, so a file is always
    /// canonical), unique ids and keys, unknown keys, and every reference (taxi path ends to taxi nodes, hop ends
    /// to stops of the same route).
    ///
    /// # Errors
    /// [`SnapshotErrors`] with one [`SnapshotError`] per problem, never empty.
    pub fn parse(bytes: &[u8]) -> Result<Snapshot, SnapshotErrors> {
        let Ok(root) = serde_json::from_slice::<Value>(bytes) else {
            let errors = vec![SnapshotError {
                pointer: String::new(),
                code: SnapshotErrorCode::NotJson,
            }];
            return Err(SnapshotErrors { errors });
        };
        let mut reader = Reader { errors: Vec::new() };
        let snapshot = reader.snapshot(&root);
        match snapshot {
            Some(parsed) if reader.errors.is_empty() => Ok(parsed),
            _ => {
                let mut errors = reader.errors;
                if errors.is_empty() {
                    errors.push(SnapshotError {
                        pointer: String::new(),
                        code: SnapshotErrorCode::WrongType,
                    });
                }
                Err(SnapshotErrors { errors })
            }
        }
    }
}

/// Escapes a key for a JSON Pointer (RFC 6901).
fn escape(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

/// Returns the pointer of a child key.
fn child(pointer: &str, key: &str) -> String {
    format!("{pointer}/{}", escape(key))
}

/// Returns whether a string is exactly `length` lowercase hex characters.
fn is_lower_hex(text: &str, length: usize) -> bool {
    let has_length = text.len() == length;
    has_length
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Walks a parsed JSON document and collects the problems.
struct Reader {
    errors: Vec<SnapshotError>,
}

type Fields = Map<String, Value>;

#[allow(
    clippy::option_option,
    reason = "the outer Option is the parse result and the inner one is a JSON null"
)]
impl Reader {
    fn push(&mut self, pointer: &str, code: SnapshotErrorCode) {
        self.errors.push(SnapshotError {
            pointer: pointer.to_owned(),
            code,
        });
    }

    /// Returns the object at `pointer`, reporting a wrong type and every key not in `allowed`.
    fn object<'a>(
        &mut self,
        value: &'a Value,
        pointer: &str,
        allowed: &[&str],
    ) -> Option<&'a Fields> {
        let Some(map) = value.as_object() else {
            self.push(pointer, SnapshotErrorCode::WrongType);
            return None;
        };
        for key in map.keys() {
            if !allowed.contains(&key.as_str()) {
                self.push(&child(pointer, key), SnapshotErrorCode::UnknownField);
            }
        }
        Some(map)
    }

    /// Returns a required field, reporting it as missing.
    fn field<'a>(&mut self, map: &'a Fields, pointer: &str, key: &str) -> Option<&'a Value> {
        let found = map.get(key);
        if found.is_none() {
            self.push(&child(pointer, key), SnapshotErrorCode::Missing);
        }
        found
    }

    fn uint(&mut self, map: &Fields, pointer: &str, key: &str, max: u64) -> Option<u64> {
        let value = self.field(map, pointer, key)?;
        self.uint_value(value, &child(pointer, key), max)
    }

    fn uint_value(&mut self, value: &Value, pointer: &str, max: u64) -> Option<u64> {
        let Some(number) = value.as_u64() else {
            let code = if value.as_i64().is_some() {
                SnapshotErrorCode::OutOfRange
            } else {
                SnapshotErrorCode::WrongType
            };
            self.push(pointer, code);
            return None;
        };
        if number > max {
            self.push(pointer, SnapshotErrorCode::OutOfRange);
            return None;
        }
        Some(number)
    }

    fn uint32(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<u32> {
        let number = self.uint(map, pointer, key, u64::from(u32::MAX))?;
        u32::try_from(number).ok()
    }

    fn uint8(&mut self, map: &Fields, pointer: &str, key: &str, max: u8) -> Option<u8> {
        let number = self.uint(map, pointer, key, u64::from(max))?;
        u8::try_from(number).ok()
    }

    /// Returns `Some(None)` for `null`, `Some(Some(n))` for a number in range.
    fn nullable_uint(
        &mut self,
        map: &Fields,
        pointer: &str,
        key: &str,
        max: u64,
    ) -> Option<Option<u64>> {
        let value = self.field(map, pointer, key)?;
        if value.is_null() {
            return Some(None);
        }
        self.uint_value(value, &child(pointer, key), max).map(Some)
    }

    fn nullable_uint32(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<Option<u32>> {
        let found = self.nullable_uint(map, pointer, key, u64::from(u32::MAX))?;
        Some(found.and_then(|number| u32::try_from(number).ok()))
    }

    fn nullable_level(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<Option<u8>> {
        let found = self.nullable_uint(map, pointer, key, 255)?;
        Some(found.and_then(|number| u8::try_from(number).ok()))
    }

    /// Returns a finite number, at least zero when `non_negative`.
    fn float(&mut self, map: &Fields, pointer: &str, key: &str, non_negative: bool) -> Option<f64> {
        let value = self.field(map, pointer, key)?;
        self.float_value(value, &child(pointer, key), non_negative)
    }

    fn float_value(&mut self, value: &Value, pointer: &str, non_negative: bool) -> Option<f64> {
        let Some(number) = value.as_f64().filter(|_| value.is_number()) else {
            self.push(pointer, SnapshotErrorCode::WrongType);
            return None;
        };
        if !number.is_finite() || (non_negative && number < 0.0) {
            self.push(pointer, SnapshotErrorCode::OutOfRange);
            return None;
        }
        Some(number)
    }

    fn boolean(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<bool> {
        let value = self.field(map, pointer, key)?;
        let found = value.as_bool();
        if found.is_none() {
            self.push(&child(pointer, key), SnapshotErrorCode::WrongType);
        }
        found
    }

    fn string(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<String> {
        let value = self.field(map, pointer, key)?;
        let found = value.as_str().map(str::to_owned);
        if found.is_none() {
            self.push(&child(pointer, key), SnapshotErrorCode::WrongType);
        }
        found
    }

    /// Returns the variant a string field names in `table`.
    fn variant<T: Copy>(
        &mut self,
        map: &Fields,
        pointer: &str,
        key: &str,
        table: &[(&str, T)],
    ) -> Option<T> {
        let text = self.string(map, pointer, key)?;
        let found = table
            .iter()
            .find(|(name, _)| *name == text)
            .map(|(_, variant)| *variant);
        if found.is_none() {
            self.push(&child(pointer, key), SnapshotErrorCode::OutOfRange);
        }
        found
    }

    fn array<'a>(&mut self, map: &'a Fields, pointer: &str, key: &str) -> Option<&'a Vec<Value>> {
        let value = self.field(map, pointer, key)?;
        let found = value.as_array();
        if found.is_none() {
            self.push(&child(pointer, key), SnapshotErrorCode::WrongType);
        }
        found
    }

    /// Reports an element that repeats or breaks the ascending order of its array.
    fn order<K: Ord + Clone>(&mut self, pointer: &str, previous: &mut Option<K>, current: &K) {
        if let Some(before) = previous.as_ref() {
            if current == before {
                self.push(pointer, SnapshotErrorCode::Duplicate);
            } else if current < before {
                self.push(pointer, SnapshotErrorCode::Unsorted);
            }
        }
        *previous = Some(current.clone());
    }

    fn names(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<Names> {
        let value = self.field(map, pointer, key)?;
        let at = child(pointer, key);
        let inner = self.object(value, &at, &["en", "es"])?;
        let en = self.string(inner, &at, "en");
        let es = self.string(inner, &at, "es");
        Some(Names { en: en?, es: es? })
    }

    fn estimated(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<Estimated> {
        let value = self.field(map, pointer, key)?;
        let at = child(pointer, key);
        let inner = self.object(value, &at, &["value", "isEstimated"])?;
        let number = self.float(inner, &at, "value", true);
        let is_estimated = self.boolean(inner, &at, "isEstimated");
        Some(Estimated {
            value: number?,
            is_estimated: is_estimated?,
        })
    }

    fn constants(&mut self, map: &Fields) -> Option<CuratedConstants> {
        let value = self.field(map, "", "constants")?;
        let keys = [
            "flightSpeedYdS",
            "hearthstoneCastS",
            "boardS",
            "alightS",
            "flightConnectS",
            "remountS",
        ];
        let inner = self.object(value, "/constants", &keys)?;
        let flight_speed = self.estimated(inner, "/constants", "flightSpeedYdS");
        let hearthstone = self.estimated(inner, "/constants", "hearthstoneCastS");
        let board = self.estimated(inner, "/constants", "boardS");
        let alight = self.estimated(inner, "/constants", "alightS");
        let flight_connect = self.estimated(inner, "/constants", "flightConnectS");
        let remount = self.estimated(inner, "/constants", "remountS");
        Some(CuratedConstants {
            flight_speed_yd_s: flight_speed?,
            hearthstone_cast_s: hearthstone?,
            board_s: board?,
            alight_s: alight?,
            flight_connect_s: flight_connect?,
            remount_s: remount?,
        })
    }

    fn units(&mut self, map: &Fields) -> Option<Units> {
        let value = self.field(map, "", "units")?;
        let keys = ["costCopperPerUnit", "delaySecondsPerUnit", "unitsVerified"];
        let inner = self.object(value, "/units", &keys)?;
        let cost = self.uint(inner, "/units", "costCopperPerUnit", u64::MAX);
        let delay = self.float(inner, "/units", "delaySecondsPerUnit", true);
        let verified = self.boolean(inner, "/units", "unitsVerified");
        Some(Units {
            cost_copper_per_unit: cost?,
            delay_seconds_per_unit: delay?,
            units_verified: verified?,
        })
    }

    fn taxi_node(&mut self, value: &Value, at: &str) -> Option<TaxiNode> {
        let keys = [
            "id",
            "mapId",
            "name",
            "x",
            "y",
            "z",
            "rawFlags",
            "factionMask",
            "factionSource",
            "onGrid",
        ];
        let map = self.object(value, at, &keys)?;
        let id = self.uint32(map, at, "id");
        let map_id = self.uint32(map, at, "mapId");
        let name = self.string(map, at, "name");
        let x = self.float(map, at, "x", false);
        let y = self.float(map, at, "y", false);
        let z = self.float(map, at, "z", false);
        let raw_flags = self.uint32(map, at, "rawFlags");
        let faction_mask = self.uint8(map, at, "factionMask", 3);
        let faction_source = self.variant(map, at, "factionSource", &FACTION_SOURCES);
        let on_grid = self.boolean(map, at, "onGrid");
        Some(TaxiNode {
            id: id?,
            map_id: map_id?,
            name: name?,
            x: x?,
            y: y?,
            z: z?,
            raw_flags: raw_flags?,
            faction_mask: faction_mask?,
            faction_source: faction_source?,
            on_grid: on_grid?,
        })
    }

    fn taxi_point(&mut self, value: &Value, at: &str) -> Option<TaxiPoint> {
        let Some(items) = value.as_array() else {
            self.push(at, SnapshotErrorCode::WrongType);
            return None;
        };
        if items.len() != 6 {
            self.push(at, SnapshotErrorCode::OutOfRange);
            return None;
        }
        let at_of = |index: usize| format!("{at}/{index}");
        let map_id = self.uint_value(&items[0], &at_of(0), u64::from(u32::MAX));
        let x = self.float_value(&items[1], &at_of(1), false);
        let y = self.float_value(&items[2], &at_of(2), false);
        let z = self.float_value(&items[3], &at_of(3), false);
        let flags = self.uint_value(&items[4], &at_of(4), u64::from(u32::MAX));
        let delay_s = self.float_value(&items[5], &at_of(5), true);
        Some(TaxiPoint {
            map_id: u32::try_from(map_id?).ok()?,
            x: x?,
            y: y?,
            z: z?,
            flags: u32::try_from(flags?).ok()?,
            delay_s: delay_s?,
        })
    }

    fn taxi_path(&mut self, value: &Value, at: &str, node_ids: &BTreeSet<u32>) -> Option<TaxiPath> {
        let keys = [
            "id",
            "from",
            "to",
            "costCopper",
            "fareIsEstimated",
            "lengthYd",
            "stopDelayS",
            "delayIsEstimated",
            "points",
        ];
        let map = self.object(value, at, &keys)?;
        let id = self.uint32(map, at, "id");
        let from = self.uint32(map, at, "from");
        let to = self.uint32(map, at, "to");
        for (end, key) in [(from, "from"), (to, "to")] {
            if end.is_some_and(|node| !node_ids.contains(&node)) {
                self.push(&child(at, key), SnapshotErrorCode::UnknownReference);
            }
        }
        let cost = self.uint(map, at, "costCopper", u64::MAX);
        let fare_is_estimated = self.boolean(map, at, "fareIsEstimated");
        let length = self.float(map, at, "lengthYd", true);
        let stop_delay = self.float(map, at, "stopDelayS", true);
        let delay_is_estimated = self.boolean(map, at, "delayIsEstimated");
        let points = self.taxi_points(map, at);
        Some(TaxiPath {
            id: id?,
            from: from?,
            to: to?,
            cost_copper: cost?,
            fare_is_estimated: fare_is_estimated?,
            length_yd: length?,
            stop_delay_s: stop_delay?,
            delay_is_estimated: delay_is_estimated?,
            points: points?,
        })
    }

    fn taxi_points(&mut self, map: &Fields, at: &str) -> Option<Vec<TaxiPoint>> {
        let items = self.array(map, at, "points")?;
        let points_at = child(at, "points");
        if items.len() < 2 {
            self.push(&points_at, SnapshotErrorCode::OutOfRange);
        }
        let parsed: Vec<Option<TaxiPoint>> = items
            .iter()
            .enumerate()
            .map(|(index, item)| self.taxi_point(item, &format!("{points_at}/{index}")))
            .collect();
        let points: Option<Vec<TaxiPoint>> = parsed.into_iter().collect();
        points.filter(|list| list.len() >= 2)
    }

    fn area(&mut self, value: &Value, at: &str) -> Option<Area> {
        let keys = [
            "id",
            "mapId",
            "parentId",
            "name",
            "factionGroupMask",
            "flags",
            "minLevel",
            "maxLevel",
            "levelSource",
            "levelIsEstimated",
            "levelFromAreaId",
            "hubFaction",
            "hubSource",
            "hubFromAreaId",
            "isSanctuary",
        ];
        let map = self.object(value, at, &keys)?;
        let id = self.uint32(map, at, "id");
        let map_id = self.uint32(map, at, "mapId");
        let parent_id = self.uint32(map, at, "parentId");
        let name = self.string(map, at, "name");
        let faction_group_mask = self.uint32(map, at, "factionGroupMask");
        let flags = self.area_flags(map, at);
        let min_level = self.nullable_level(map, at, "minLevel");
        let max_level = self.nullable_level(map, at, "maxLevel");
        let level_source = self.variant(map, at, "levelSource", &LEVEL_SOURCES);
        let level_is_estimated = self.boolean(map, at, "levelIsEstimated");
        let level_from = self.nullable_uint32(map, at, "levelFromAreaId");
        let hub_faction = self.hub_faction(map, at);
        let hub_source = self.variant(map, at, "hubSource", &HUB_SOURCES);
        let hub_from = self.nullable_uint32(map, at, "hubFromAreaId");
        let is_sanctuary = self.boolean(map, at, "isSanctuary");
        Some(Area {
            id: id?,
            map_id: map_id?,
            parent_id: parent_id?,
            name: name?,
            faction_group_mask: faction_group_mask?,
            flags: flags?,
            min_level: min_level?,
            max_level: max_level?,
            level_source: level_source?,
            level_is_estimated: level_is_estimated?,
            level_from_area_id: level_from?,
            hub_faction: hub_faction?,
            hub_source: hub_source?,
            hub_from_area_id: hub_from?,
            is_sanctuary: is_sanctuary?,
        })
    }

    fn area_flags(&mut self, map: &Fields, at: &str) -> Option<[u32; 2]> {
        let items = self.array(map, at, "flags")?;
        let flags_at = child(at, "flags");
        if items.len() != 2 {
            self.push(&flags_at, SnapshotErrorCode::OutOfRange);
            return None;
        }
        let first = self.uint_value(&items[0], &format!("{flags_at}/0"), u64::from(u32::MAX));
        let second = self.uint_value(&items[1], &format!("{flags_at}/1"), u64::from(u32::MAX));
        Some([u32::try_from(first?).ok()?, u32::try_from(second?).ok()?])
    }

    /// Returns `Some(None)` for `null` and `Some(Some(faction))` for a known faction.
    fn hub_faction(&mut self, map: &Fields, at: &str) -> Option<Option<HubFaction>> {
        let value = self.field(map, at, "hubFaction")?;
        if value.is_null() {
            return Some(None);
        }
        self.variant(map, at, "hubFaction", &HUB_FACTIONS).map(Some)
    }

    fn stop(&mut self, value: &Value, at: &str) -> Option<SnapshotStop> {
        let keys = [
            "key",
            "names",
            "mapId",
            "x",
            "y",
            "z",
            "boardRadiusYd",
            "onGrid",
        ];
        let map = self.object(value, at, &keys)?;
        let key = self.string(map, at, "key");
        let names = self.names(map, at, "names");
        let map_id = self.uint32(map, at, "mapId");
        let x = self.float(map, at, "x", false);
        let y = self.float(map, at, "y", false);
        let z = self.float(map, at, "z", false);
        let radius = self.float(map, at, "boardRadiusYd", true);
        let on_grid = self.boolean(map, at, "onGrid");
        Some(SnapshotStop {
            key: key?,
            names: names?,
            map_id: map_id?,
            x: x?,
            y: y?,
            z: z?,
            board_radius_yd: radius?,
            on_grid: on_grid?,
        })
    }

    fn hop(
        &mut self,
        value: &Value,
        at: &str,
        stop_keys: &BTreeSet<String>,
    ) -> Option<SnapshotHop> {
        let keys = [
            "from",
            "to",
            "rideS",
            "rideIsEstimated",
            "waitS",
            "waitIsEstimated",
        ];
        let map = self.object(value, at, &keys)?;
        let from = self.string(map, at, "from");
        let to = self.string(map, at, "to");
        for (end, key) in [(&from, "from"), (&to, "to")] {
            if end.as_ref().is_some_and(|stop| !stop_keys.contains(stop)) {
                self.push(&child(at, key), SnapshotErrorCode::UnknownReference);
            }
        }
        let ride = self.float(map, at, "rideS", true);
        let ride_is_estimated = self.boolean(map, at, "rideIsEstimated");
        let wait = self.float(map, at, "waitS", true);
        let wait_is_estimated = self.boolean(map, at, "waitIsEstimated");
        Some(SnapshotHop {
            from: from?,
            to: to?,
            ride_s: ride?,
            ride_is_estimated: ride_is_estimated?,
            wait_s: wait?,
            wait_is_estimated: wait_is_estimated?,
        })
    }

    /// Reads the stops of a route and reports repeated keys; returns the stops and the set of their keys.
    fn stops(&mut self, map: &Fields, at: &str) -> (Option<Vec<SnapshotStop>>, BTreeSet<String>) {
        let mut keys = BTreeSet::new();
        let Some(items) = self.array(map, at, "stops") else {
            return (None, keys);
        };
        let stops_at = child(at, "stops");
        let mut parsed = Vec::new();
        for (index, item) in items.iter().enumerate() {
            let item_at = format!("{stops_at}/{index}");
            let stop = self.stop(item, &item_at);
            if let Some(found) = &stop {
                if !keys.insert(found.key.clone()) {
                    self.push(&child(&item_at, "key"), SnapshotErrorCode::Duplicate);
                }
            }
            parsed.push(stop);
        }
        let stops: Option<Vec<SnapshotStop>> = parsed.into_iter().collect();
        (stops, keys)
    }

    fn hops(
        &mut self,
        map: &Fields,
        at: &str,
        stop_keys: &BTreeSet<String>,
    ) -> Option<Vec<SnapshotHop>> {
        let items = self.array(map, at, "hops")?;
        let hops_at = child(at, "hops");
        let parsed: Vec<Option<SnapshotHop>> = items
            .iter()
            .enumerate()
            .map(|(index, item)| self.hop(item, &format!("{hops_at}/{index}"), stop_keys))
            .collect();
        parsed.into_iter().collect()
    }

    fn route(&mut self, value: &Value, at: &str) -> Option<SnapshotRoute> {
        let keys = [
            "key",
            "kind",
            "names",
            "faction",
            "fareCopper",
            "fareIsEstimated",
            "minLevel",
            "taxiPathId",
            "stops",
            "hops",
        ];
        let map = self.object(value, at, &keys)?;
        let key = self.string(map, at, "key");
        let kind = self.variant(map, at, "kind", &ROUTE_KINDS);
        let names = self.names(map, at, "names");
        let faction = self.variant(map, at, "faction", &ROUTE_FACTIONS);
        let fare = self.uint(map, at, "fareCopper", u64::MAX);
        let fare_is_estimated = self.boolean(map, at, "fareIsEstimated");
        let min_level = self.nullable_level(map, at, "minLevel");
        let taxi_path_id = self.nullable_uint32(map, at, "taxiPathId");
        let (stops, stop_keys) = self.stops(map, at);
        let hops = self.hops(map, at, &stop_keys);
        Some(SnapshotRoute {
            key: key?,
            kind: kind?,
            names: names?,
            faction: faction?,
            fare_copper: fare?,
            fare_is_estimated: fare_is_estimated?,
            min_level: min_level?,
            taxi_path_id: taxi_path_id?,
            stops: stops?,
            hops: hops?,
        })
    }

    fn vector3(&mut self, map: &Fields, at: &str, key: &str) -> Option<[f64; 3]> {
        let items = self.array(map, at, key)?;
        let vector_at = child(at, key);
        if items.len() != 3 {
            self.push(&vector_at, SnapshotErrorCode::OutOfRange);
            return None;
        }
        let x = self.float_value(&items[0], &format!("{vector_at}/0"), false);
        let y = self.float_value(&items[1], &format!("{vector_at}/1"), false);
        let z = self.float_value(&items[2], &format!("{vector_at}/2"), false);
        Some([x?, y?, z?])
    }

    fn elevator(&mut self, value: &Value, at: &str) -> Option<ElevatorRecord> {
        let keys = [
            "linkId",
            "key",
            "geometryHash",
            "names",
            "mapId",
            "bottom",
            "top",
            "radiusYd",
            "bidirectional",
            "rideS",
            "rideIsEstimated",
            "waitS",
            "waitIsEstimated",
        ];
        let map = self.object(value, at, &keys)?;
        let link_id = self.uint32(map, at, "linkId");
        let key = self.string(map, at, "key");
        let geometry_hash = self.string(map, at, "geometryHash");
        if geometry_hash
            .as_ref()
            .is_some_and(|hash| !is_lower_hex(hash, 16))
        {
            self.push(&child(at, "geometryHash"), SnapshotErrorCode::OutOfRange);
        }
        let names = self.names(map, at, "names");
        let map_id = self.uint32(map, at, "mapId");
        let bottom = self.vector3(map, at, "bottom");
        let top = self.vector3(map, at, "top");
        let radius = self.float(map, at, "radiusYd", true);
        let bidirectional = self.boolean(map, at, "bidirectional");
        let ride = self.float(map, at, "rideS", true);
        let ride_is_estimated = self.boolean(map, at, "rideIsEstimated");
        let wait = self.float(map, at, "waitS", true);
        let wait_is_estimated = self.boolean(map, at, "waitIsEstimated");
        Some(ElevatorRecord {
            link_id: link_id?,
            key: key?,
            geometry_hash: geometry_hash?,
            names: names?,
            map_id: map_id?,
            bottom: bottom?,
            top: top?,
            radius_yd: radius?,
            bidirectional: bidirectional?,
            ride_s: ride?,
            ride_is_estimated: ride_is_estimated?,
            wait_s: wait?,
            wait_is_estimated: wait_is_estimated?,
        })
    }

    fn summary(&mut self, map: &Fields) -> Option<ImportSummary> {
        let value = self.field(map, "", "summary")?;
        let keys = [
            "taxiNodes",
            "taxiNodesWithoutFaction",
            "taxiPaths",
            "taxiPathsDropped",
            "areas",
            "areasEncrypted",
            "areasByLevelSource",
            "hubsAlliance",
            "hubsHorde",
            "transportRoutes",
            "elevators",
            "adtsGridded",
            "adtsUnreadable",
        ];
        let inner = self.object(value, "/summary", &keys)?;
        let at = "/summary";
        let taxi_nodes = self.uint32(inner, at, "taxiNodes");
        let without_faction = self.uint32(inner, at, "taxiNodesWithoutFaction");
        let taxi_paths = self.uint32(inner, at, "taxiPaths");
        let paths_dropped = self.uint32(inner, at, "taxiPathsDropped");
        let areas = self.uint32(inner, at, "areas");
        let encrypted = self.uint32(inner, at, "areasEncrypted");
        let by_source = self.by_level_source(inner);
        let hubs_alliance = self.uint32(inner, at, "hubsAlliance");
        let hubs_horde = self.uint32(inner, at, "hubsHorde");
        let routes = self.uint32(inner, at, "transportRoutes");
        let elevators = self.uint32(inner, at, "elevators");
        let gridded = self.uint32(inner, at, "adtsGridded");
        let unreadable = self.uint32(inner, at, "adtsUnreadable");
        Some(ImportSummary {
            taxi_nodes: taxi_nodes?,
            taxi_nodes_without_faction: without_faction?,
            taxi_paths: taxi_paths?,
            taxi_paths_dropped: paths_dropped?,
            areas: areas?,
            areas_encrypted: encrypted?,
            areas_by_level_source: by_source?,
            hubs_alliance: hubs_alliance?,
            hubs_horde: hubs_horde?,
            transport_routes: routes?,
            elevators: elevators?,
            adts_gridded: gridded?,
            adts_unreadable: unreadable?,
        })
    }

    fn by_level_source(&mut self, summary: &Fields) -> Option<BTreeMap<String, u32>> {
        let value = self.field(summary, "/summary", "areasByLevelSource")?;
        let at = "/summary/areasByLevelSource";
        let Some(counts) = value.as_object() else {
            self.push(at, SnapshotErrorCode::WrongType);
            return None;
        };
        let mut result = Some(BTreeMap::new());
        for (name, count) in counts {
            let count_at = child(at, name);
            let is_known = LEVEL_SOURCES.iter().any(|(known, _)| known == name);
            if !is_known {
                self.push(&count_at, SnapshotErrorCode::UnknownField);
            }
            let number = self.uint_value(count, &count_at, u64::from(u32::MAX));
            let number = number.and_then(|found| u32::try_from(found).ok());
            match (result.as_mut(), number) {
                (Some(target), Some(found)) => {
                    target.insert(name.clone(), found);
                }
                _ => result = None,
            }
        }
        result
    }

    /// Reads an array of records that must be strictly ascending by an id.
    fn records<T, K: Ord + Clone>(
        &mut self,
        root: &Fields,
        key: &str,
        parse_one: &mut dyn FnMut(&mut Self, &Value, &str) -> Option<T>,
        order_key: impl Fn(&T) -> (K, &'static str),
    ) -> Option<Vec<T>> {
        let items = self.array(root, "", key)?;
        let list_at = child("", key);
        let mut previous: Option<K> = None;
        let mut parsed = Vec::new();
        for (index, item) in items.iter().enumerate() {
            let item_at = format!("{list_at}/{index}");
            let record = parse_one(self, item, &item_at);
            if let Some(found) = &record {
                let (sort_key, field) = order_key(found);
                self.order(&child(&item_at, field), &mut previous, &sort_key);
            }
            parsed.push(record);
        }
        parsed.into_iter().collect()
    }

    /// Reads a sorted, unique list of ids.
    fn id_list(&mut self, root: &Fields, key: &str) -> Option<Vec<u32>> {
        let items = self.array(root, "", key)?;
        let list_at = child("", key);
        let mut previous: Option<u32> = None;
        let mut ids = Vec::new();
        for (index, item) in items.iter().enumerate() {
            let item_at = format!("{list_at}/{index}");
            let number = self.uint_value(item, &item_at, u64::from(u32::MAX));
            let id = number.and_then(|found| u32::try_from(found).ok());
            if let Some(found) = id {
                self.order(&item_at, &mut previous, &found);
            }
            ids.push(id);
        }
        ids.into_iter().collect()
    }

    /// Checks `format` and `version`.
    fn header(&mut self, root: &Fields) {
        if let Some(format) = root.get("format") {
            match format.as_str() {
                None => self.push("/format", SnapshotErrorCode::WrongType),
                Some(found) if found != FORMAT_NAME => {
                    self.push("/format", SnapshotErrorCode::UnknownFormat);
                }
                Some(_) => {}
            }
        } else {
            self.push("/format", SnapshotErrorCode::Missing);
        }
        if let Some(version) = root.get("version") {
            match version.as_u64() {
                None => self.push("/version", SnapshotErrorCode::WrongType),
                Some(found) if found != VERSION => {
                    self.push("/version", SnapshotErrorCode::UnsupportedVersion { found });
                }
                Some(_) => {}
            }
        } else {
            self.push("/version", SnapshotErrorCode::Missing);
        }
    }

    fn snapshot(&mut self, value: &Value) -> Option<Snapshot> {
        let keys = [
            "format",
            "version",
            "build",
            "curatedVersion",
            "curatedRevision",
            "units",
            "constants",
            "taxiNodes",
            "taxiPaths",
            "droppedTaxiPathIds",
            "areas",
            "encryptedAreaIds",
            "transportRoutes",
            "elevators",
            "summary",
        ];
        let root = self.object(value, "", &keys)?;
        self.header(root);
        let build = self.string(root, "", "build");
        let curated_version = self.uint32(root, "", "curatedVersion");
        let curated_revision = self.uint32(root, "", "curatedRevision");
        let units = self.units(root);
        let constants = self.constants(root);
        let taxi_nodes = self.records(
            root,
            "taxiNodes",
            &mut |reader, item, at| reader.taxi_node(item, at),
            |node: &TaxiNode| (node.id, "id"),
        );
        let node_ids = raw_ids(root, "taxiNodes", "id");
        let taxi_paths = self.records(
            root,
            "taxiPaths",
            &mut |reader, item, at| reader.taxi_path(item, at, &node_ids),
            |path: &TaxiPath| (path.id, "id"),
        );
        let dropped = self.id_list(root, "droppedTaxiPathIds");
        let areas = self.records(
            root,
            "areas",
            &mut |reader, item, at| reader.area(item, at),
            |area: &Area| (area.id, "id"),
        );
        let encrypted = self.id_list(root, "encryptedAreaIds");
        let routes = self.records(
            root,
            "transportRoutes",
            &mut |reader, item, at| reader.route(item, at),
            |route: &SnapshotRoute| (route.key.clone(), "key"),
        );
        let elevators = self.elevators(root);
        let summary = self.summary(root);
        Some(Snapshot {
            build: build?,
            curated_version: curated_version?,
            curated_revision: curated_revision?,
            units: units?,
            constants: constants?,
            taxi_nodes: taxi_nodes?,
            taxi_paths: taxi_paths?,
            dropped_taxi_path_ids: dropped?,
            areas: areas?,
            encrypted_area_ids: encrypted?,
            transport_routes: routes?,
            elevators: elevators?,
            summary: summary?,
        })
    }

    /// Reads the elevators: ascending link ids and unique keys.
    fn elevators(&mut self, root: &Fields) -> Option<Vec<ElevatorRecord>> {
        let mut keys = BTreeSet::new();
        let list = self.records(
            root,
            "elevators",
            &mut |reader, item, at| reader.elevator(item, at),
            |elevator: &ElevatorRecord| (elevator.link_id, "linkId"),
        )?;
        for (index, elevator) in list.iter().enumerate() {
            if !keys.insert(elevator.key.clone()) {
                let at = format!("/elevators/{index}/key");
                self.push(&at, SnapshotErrorCode::Duplicate);
            }
        }
        Some(list)
    }
}

/// Returns the integer `key` of every object of the array `list`, whatever else is wrong with the object.
fn raw_ids(root: &Fields, list: &str, key: &str) -> BTreeSet<u32> {
    root.get(list)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get(key).and_then(Value::as_u64))
                .filter_map(|id| u32::try_from(id).ok())
                .collect()
        })
        .unwrap_or_default()
}
