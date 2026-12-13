"""Unit tests for FlightData.lua, Places.lua, zone resolution, and service NPC point building."""

from __future__ import annotations

from wowmap_import.npcs import NpcFlag, NpcRecord
from wowmap_import.points import (
    ZoneResolver,
    build_service_points,
    parse_flight_data_lua,
    parse_lua_quoted_int_tables,
    parse_places_transports_lua,
)
from wowread.db2 import UiMapAssignment

_SYNTHETIC_FLIGHTS_LUA = """
local _, ns = ...
ns.MapFlights = {
    nodes = {
        [2] = { "Stormwind, Elwynn", 0, -8832.8, 478.6, 1 },
        [23] = { "Orgrimmar, Durotar", 1, 1677.6, -4315.7, 2 },
        [59] = { "Dun Baldar, Alterac Valley", 30, 574.2, -46.7, 1 },
        [62] = { "Nighthaven, Moonglade", 1, 7793.6, -2403.5, 1, "DRUID" },
        [80] = { "Ratchet, The Barrens", 1, -894.6, -3773.0, 3 },
    },
    paths = {
        { 2, 4, 2290, 110, { -8842, 491 } },
    },
}
"""

_SYNTHETIC_PLACES_LUA = """
local _, ns = ...
ns.MapPlaces = {
    transports = {
        { "boat", "Booty Bay - Ratchet", 1, -1005.6, -3841.6, 0, -14277.7, 582.9 },
        { "boat", "Booty Bay - Ratchet", 1, -1005.6, -3841.6, 0, -14277.7, 582.9 },
        { "zeppelin", "Grom'gol - Orgrimmar", 0, -12464.0, 231.6, 1, 1360.9, -4631.3, faction = "Horde" },
        { "airship", "Alterac Mountains - Zephras Isle", 2991, 1848.3, 569.1, 0, 544.8, 424.2 },
        { "boat", "Ignored BG Ferry", 30, 100.0, 200.0, 0, 0.0, 0.0 },
    },
}
"""


def test_parse_flight_data_lua_maps_factions_and_skips_non_layout_maps() -> None:
    """Flight parser maps factionBits to icons, records faction in meta, and skips map 30."""
    points = parse_flight_data_lua(_SYNTHETIC_FLIGHTS_LUA)
    assert len(points) == 4
    by_label = {p.label: p for p in points}

    sw = by_label["Stormwind, Elwynn"]
    assert sw.layer == "flights"
    assert sw.icon == "flight_alliance"
    assert sw.map_id == 0
    assert sw.meta["faction"] == "alliance"
    assert sw.meta["taxi_node_id"] == 2

    org = by_label["Orgrimmar, Durotar"]
    assert org.icon == "flight_horde"
    assert org.meta["faction"] == "horde"

    ratchet = by_label["Ratchet, The Barrens"]
    assert ratchet.icon == "flight_neutral"
    assert ratchet.meta["faction"] == "neutral"

    moonglade = by_label["Nighthaven, Moonglade"]
    assert moonglade.sublabel == "Druid only"
    assert moonglade.meta["class"] == "DRUID"


def test_parse_places_transports_lua_maps_icons_and_deduplicates() -> None:
    """Transport parser maps boat/zeppelin/airship icons, keeps map 2991, skips map 30, and deduplicates."""
    points = parse_places_transports_lua(_SYNTHETIC_PLACES_LUA)
    assert len(points) == 3

    boat, zep, airship = points
    assert boat.layer == "transport"
    assert boat.kind == "boat"
    assert boat.icon == "boat"
    assert boat.map_id == 1

    assert zep.kind == "zeppelin"
    assert zep.icon == "zeppelin"
    assert zep.meta["faction"] == "horde"

    assert airship.kind == "airship"
    assert airship.icon == "zeppelin"
    assert airship.map_id == 2991


def test_zone_resolver_handles_overrides_suppression_and_parent_chains() -> None:
    """ZoneResolver applies overrides, suppresses uiMapId=0, and follows subzone parents safely."""
    area_lua = """
    ZoneDB.private.areaIdToUiMapIdOverride = [[return {
        [2257] = 0,
        [12] = 1429,
    }]]
    ZoneDB.private.areaIdToUiMapId = [[return {
        [12] = 9999,
        [1519] = 1453,
    }]]
    """
    subzone_lua = """
    ZoneDB.private.subZoneToParentZone = [[return {
        [6170] = 12,
        [9001] = 9002,
        [9002] = 9001,
    }]]
    """
    area_tables = parse_lua_quoted_int_tables(area_lua)
    sub_tables = parse_lua_quoted_int_tables(subzone_lua)

    merged_area = dict(area_tables["areaIdToUiMapId"])
    merged_area.update(area_tables["areaIdToUiMapIdOverride"])
    resolver = ZoneResolver(area_to_uimap=merged_area, subzone_to_parent=sub_tables["subZoneToParentZone"])

    assert resolver.resolve_uimap_id(12) == 1429
    assert resolver.resolve_uimap_id(1519) == 1453
    assert resolver.resolve_uimap_id(6170) == 1429
    assert resolver.resolve_uimap_id(2257) is None
    assert resolver.resolve_uimap_id(9001) is None


def test_build_service_points_filters_and_deduplicates_nearby_spawns() -> None:
    """Service point builder emits only service NPCs and collapses nearby duplicate spawns."""
    npcs = [
        NpcRecord(54, "Corina Steele", "Weaponsmith", "alliance", "service", "repair", 0, int(NpcFlag.REPAIR)),
        NpcRecord(352, "Dungar Longdrink", "Gryphon Master", "alliance", "flight_master", None, 0, int(NpcFlag.FLIGHT_MASTER)),
    ]
    spawns = {
        # First two points are ~1 yard apart (deduplicated); third is far away (kept)
        54: {12: [(41.53, 65.90), (41.55, 65.91), (55.00, 40.00)]},
        352: {12: [(50.0, 50.0)]},
    }
    resolver = ZoneResolver(area_to_uimap={12: 1429}, subzone_to_parent={})
    assignments = {
        1429: UiMapAssignment(
            assignment_id=1,
            ui_map_id=1429,
            map_id=0,
            area_id=12,
            ui_min=(0.0, 0.0),
            ui_max=(1.0, 1.0),
            min_x=-10254.0,
            min_y=-1935.0,
            min_z=-1e6,
            max_x=-7939.0,
            max_y=1535.0,
            max_z=1e6,
        )
    }

    points = build_service_points(npcs, spawns, resolver, assignments, dedup_radius_yards=8.0)
    assert len(points) == 2
    assert all(p.layer == "services" for p in points)
    assert all(p.npc_id == 54 for p in points)
    assert all(p.icon == "repair" for p in points)
    assert all(p.label == "Corina Steele" for p in points)
    assert all(p.sublabel == "Weaponsmith" for p in points)
