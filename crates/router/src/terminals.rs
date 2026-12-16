//! Per-map tables of snapped transport terminals (taxi nodes and curated route stops) and profile filtering.

use std::collections::BTreeMap;

use routedata::curated::RouteFaction;
use routedata::danger::Faction;
use routedata::data::RouteData;

use crate::cost::CostModel;
use crate::model::{ResolvedProfile, Terminal, TerminalId, TerminalKind};
use crate::oracle::{NavOracle, OracleError, SnapInput, SnapResult, SnapRule};

/// Snap radius in yards for taxi nodes. Lead check LC25 may change it.
pub const TERMINAL_SNAP_RADIUS_YD: f32 = 40.0;

/// Snapped transport terminals of one map for one `(route_data_generation, nav_generation)` pair.
#[derive(Clone, Debug)]
pub struct TerminalTable {
    map_id: u32,
    terminals: Vec<Terminal>,
    by_id: BTreeMap<TerminalId, usize>,
}

impl TerminalTable {
    /// Snaps every taxi node and curated route stop on `map_id` using `oracle` and `model`.
    ///
    /// Terminals that do not snap within their radius (`TERMINAL_SNAP_RADIUS_YD` for taxi nodes,
    /// `board_radius_yd` for route stops) are excluded from the table and returned in the unusable id list.
    ///
    /// # Errors
    /// [`OracleError`] if any snap fails with a hard oracle error.
    pub fn build(
        data: &RouteData,
        map_id: u32,
        oracle: &mut dyn NavOracle,
        model: &CostModel,
    ) -> Result<(TerminalTable, Vec<TerminalId>), OracleError> {
        let mut terminals = Vec::new();
        let mut unusable = Vec::new();
        let mut by_id = BTreeMap::new();
        let cost = model.cost_profile();

        for node in &data.snapshot().taxi_nodes {
            if node.map_id != map_id {
                continue;
            }
            let id = TerminalId::TaxiNode(node.id);
            #[allow(
                clippy::cast_possible_truncation,
                reason = "world z coordinate fits in f32"
            )]
            let input = SnapInput {
                map_id,
                x: node.x,
                y: node.y,
                z: Some(node.z as f32),
                radius_yd: TERMINAL_SNAP_RADIUS_YD,
                rule: SnapRule::Terminal,
            };
            match oracle.snap(input, cost)? {
                SnapResult::Snapped {
                    at, tiles_missing, ..
                } => {
                    let index = terminals.len();
                    by_id.insert(id.clone(), index);
                    terminals.push(Terminal {
                        id,
                        at,
                        kind: TerminalKind::TaxiNode {
                            faction_mask: node.faction_mask,
                        },
                        tiles_missing,
                    });
                }
                SnapResult::TooFar { .. } => {
                    unusable.push(id);
                }
            }
        }

        for route in &data.snapshot().transport_routes {
            for stop in &route.stops {
                if stop.map_id != map_id {
                    continue;
                }
                let id = TerminalId::RouteStop {
                    route_key: route.key.clone(),
                    stop_key: stop.key.clone(),
                };
                #[allow(
                    clippy::cast_possible_truncation,
                    reason = "world z coordinate and board radius fit in f32"
                )]
                let input = SnapInput {
                    map_id,
                    x: stop.x,
                    y: stop.y,
                    z: Some(stop.z as f32),
                    radius_yd: stop.board_radius_yd as f32,
                    rule: SnapRule::Terminal,
                };
                match oracle.snap(input, cost)? {
                    SnapResult::Snapped {
                        at, tiles_missing, ..
                    } => {
                        let index = terminals.len();
                        by_id.insert(id.clone(), index);
                        terminals.push(Terminal {
                            id,
                            at,
                            kind: TerminalKind::RouteStop {
                                faction: route.faction,
                                min_level: route.min_level,
                            },
                            tiles_missing,
                        });
                    }
                    SnapResult::TooFar { .. } => {
                        unusable.push(id);
                    }
                }
            }
        }

        let table = TerminalTable {
            map_id,
            terminals,
            by_id,
        };
        Ok((table, unusable))
    }

    /// Returns the map id of this table.
    #[must_use]
    pub fn map_id(&self) -> u32 {
        self.map_id
    }

    /// Returns all snapped terminals on this map regardless of profile.
    #[must_use]
    pub fn all(&self) -> &[Terminal] {
        &self.terminals
    }

    /// Looks up a snapped terminal by id.
    #[must_use]
    pub fn get(&self, id: &TerminalId) -> Option<&Terminal> {
        let &index = self.by_id.get(id)?;
        self.terminals.get(index)
    }

    /// Returns the terminals of this map that `profile` may use (applying faction, locked taxi nodes and
    /// minimum level). Locked taxi node ids that do not exist in the table are ignored.
    #[must_use]
    pub fn usable<'a>(&'a self, profile: &ResolvedProfile) -> Vec<&'a Terminal> {
        let faction_bit: u8 = match profile.faction {
            Faction::Alliance => 0x1,
            Faction::Horde => 0x2,
        };
        self.terminals
            .iter()
            .filter(|terminal| match (&terminal.id, terminal.kind) {
                (TerminalId::TaxiNode(node_id), TerminalKind::TaxiNode { faction_mask }) => {
                    let faction_ok = (faction_mask & faction_bit) != 0;
                    let is_unlocked = !profile.locked_taxi_node_ids.contains(node_id);
                    faction_ok && is_unlocked
                }
                (TerminalId::RouteStop { .. }, TerminalKind::RouteStop { faction, min_level }) => {
                    let faction_ok = match faction {
                        RouteFaction::Neutral => true,
                        RouteFaction::Alliance => profile.faction == Faction::Alliance,
                        RouteFaction::Horde => profile.faction == Faction::Horde,
                    };
                    let level_ok = min_level.is_none_or(|min| profile.level >= min);
                    faction_ok && level_ok
                }
                _ => false,
            })
            .collect()
    }
}
