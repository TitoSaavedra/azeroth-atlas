"""Parsers and point builders for flights, transports, and QuestieDB service NPC spawns."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import math
from pathlib import Path
import re

from wowread.db2 import UiMapAssignment

from .coords import wow_to_lng_lat
from .npcs import MapPointRecord, NpcRecord
from .world import LAYOUT

_LAYOUT_MAP_IDS: frozenset[int] = frozenset(p.map_id for p in LAYOUT)

_FLIGHT_FACTION_MAP: dict[int, tuple[str, str]] = {
    1: ("flight_alliance", "alliance"),
    2: ("flight_horde", "horde"),
    3: ("flight_neutral", "neutral"),
}

_TRANSPORT_ICON_MAP: dict[str, str] = {
    "boat": "boat",
    "zeppelin": "zeppelin",
    "airship": "zeppelin",
}

_VALID_SERVICE_ICONS: frozenset[str] = frozenset(
    {
        "vendor",
        "repair",
        "innkeeper",
        "banker",
        "auctioneer",
        "stable",
        "class_trainer",
        "prof_trainer",
        "spirit",
        "mailbox",
        "barber",
        "transmogrifier",
    }
)

_FLIGHT_NODE_RE = re.compile(
    r"^\s*\[(\d+)\]\s*=\s*\{\s*"
    r'"((?:[^"\\]|\\.)*)"\s*,\s*'
    r"(-?\d+)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)\s*,\s*"
    r"(\d+)"
    r'(?:\s*,\s*"((?:[^"\\]|\\.)*)")?'
    r"\s*,?\s*\}\s*,?\s*(?:--.*)?$"
)

_TRANSPORT_ENTRY_RE = re.compile(
    r"^\s*\{\s*"
    r'"((?:[^"\\]|\\.)*)"\s*,\s*'
    r'"((?:[^"\\]|\\.)*)"\s*,\s*'
    r"(-?\d+)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)\s*,\s*"
    r"(-?\d+)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)\s*,\s*"
    r"(-?\d+(?:\.\d+)?)"
    r"(.*?)\}\s*,?\s*(?:--.*)?$"
)

_FACTION_KV_RE = re.compile(r'\bfaction\s*=\s*"([^"]+)"')
_LUA_INT_ENTRY_RE = re.compile(r"^\s*\[(\d+)\]\s*=\s*(\d+)\s*,?\s*(?:--.*)?$")

DEFAULT_SERVICE_DEDUP_YARDS: float = 8.0
_MAX_PARENT_CHAIN_DEPTH: int = 8


def _unescape_lua_string(raw: str) -> str:
    """Unescape simple backslash escapes in a double-quoted Lua string literal.

    Args:
        raw: Raw string content without surrounding quotes.

    Returns:
        Unescaped string.
    """
    return raw.replace('\\"', '"').replace("\\\\", "\\")


def _extract_lua_table_lines(lua_text: str, field_name: str) -> list[str]:
    """Extract the lines inside a named `<field_name> = { ... }` Lua table block.

    Args:
        lua_text: Full Lua source text.
        field_name: Table key to locate (for example `"nodes"` or `"transports"`).

    Returns:
        Lines strictly inside the matched table block, or an empty list if not found.
    """
    start_re = re.compile(rf"^\s*{re.escape(field_name)}\s*=\s*\{{\s*(?:--.*)?$")
    lines: list[str] = []
    depth = 0
    inside = False

    for line in lua_text.splitlines():
        if not inside:
            if start_re.match(line):
                inside = True
                depth = 1
            continue

        code = line.split("--", 1)[0]
        depth += code.count("{") - code.count("}")
        if depth <= 0:
            break
        lines.append(line)

    return lines


def parse_flight_data_lua(lua_text: str) -> list[MapPointRecord]:
    """Parse OpenMap `FlightData.lua` nodes into `layer="flights"` map points.

    Nodes on continents not present in `LAYOUT` (for example map `30`, Alterac Valley) are skipped.

    Args:
        lua_text: Contents of `OpenMap/Data/Forever/FlightData.lua`.

    Returns:
        List of :class:`MapPointRecord` items in `layer="flights"`.
    """
    points: list[MapPointRecord] = []
    for line in _extract_lua_table_lines(lua_text, "nodes"):
        match = _FLIGHT_NODE_RE.match(line)
        if not match:
            continue

        node_id = int(match.group(1))
        name = _unescape_lua_string(match.group(2))
        map_id = int(match.group(3))
        wow_x = float(match.group(4))
        wow_y = float(match.group(5))
        faction_bits = int(match.group(6))
        class_restriction = _unescape_lua_string(match.group(7)) if match.group(7) else None

        if map_id not in _LAYOUT_MAP_IDS:
            continue

        coords = wow_to_lng_lat(map_id, wow_x, wow_y)
        if coords is None:
            continue
        lng, lat = coords

        icon, faction = _FLIGHT_FACTION_MAP.get(faction_bits, ("flight_neutral", "neutral"))
        meta: dict[str, object] = {
            "taxi_node_id": node_id,
            "faction": faction,
            "faction_bits": faction_bits,
        }
        if class_restriction:
            meta["class"] = class_restriction

        sublabel = f"{class_restriction.title()} only" if class_restriction else None
        points.append(
            MapPointRecord(
                layer="flights",
                kind="flight_master",
                icon=icon,
                map_id=map_id,
                npc_id=None,
                label=name,
                sublabel=sublabel,
                lng=lng,
                lat=lat,
                meta=meta,
            )
        )
    return points


def load_flight_points(flight_data_path: Path) -> list[MapPointRecord]:
    """Read `FlightData.lua` from disk and parse flight nodes into `MapPointRecord`s.

    Args:
        flight_data_path: Path to `OpenMap/Data/Forever/FlightData.lua`.

    Returns:
        List of `layer="flights"` :class:`MapPointRecord` items.
    """
    return parse_flight_data_lua(flight_data_path.read_text(encoding="utf-8"))


def parse_places_transports_lua(lua_text: str) -> list[MapPointRecord]:
    """Parse OpenMap `Places.lua` `transports` entries into `layer="transport"` map points.

    Entries whose origin continent is not in `LAYOUT` (`0`, `1`, `2991`) are skipped. Identical terminals
    (matching kind, route, continent, and coordinates rounded to 0.1 yards) are deduplicated.

    Args:
        lua_text: Contents of `OpenMap/Data/Forever/Places.lua`.

    Returns:
        List of :class:`MapPointRecord` items in `layer="transport"`.
    """
    points: list[MapPointRecord] = []
    seen_terminals: set[tuple[str, str, int, float, float]] = set()

    for line in _extract_lua_table_lines(lua_text, "transports"):
        match = _TRANSPORT_ENTRY_RE.match(line)
        if not match:
            continue

        kind = _unescape_lua_string(match.group(1)).lower()
        route = _unescape_lua_string(match.group(2))
        map_id = int(match.group(3))
        wow_x = float(match.group(4))
        wow_y = float(match.group(5))
        to_map_id = int(match.group(6))
        to_x = float(match.group(7))
        to_y = float(match.group(8))
        trailing = match.group(9) or ""

        if map_id not in _LAYOUT_MAP_IDS:
            continue

        icon = _TRANSPORT_ICON_MAP.get(kind)
        if icon is None:
            continue

        dedup_key = (kind, route, map_id, round(wow_x, 1), round(wow_y, 1))
        if dedup_key in seen_terminals:
            continue
        seen_terminals.add(dedup_key)

        coords = wow_to_lng_lat(map_id, wow_x, wow_y)
        if coords is None:
            continue
        lng, lat = coords

        meta: dict[str, object] = {
            "route": route,
            "transport_kind": kind,
            "to_map_id": to_map_id,
            "to_x": to_x,
            "to_y": to_y,
        }
        faction_match = _FACTION_KV_RE.search(trailing)
        if faction_match:
            meta["faction"] = faction_match.group(1).lower()

        points.append(
            MapPointRecord(
                layer="transport",
                kind=kind,
                icon=icon,
                map_id=map_id,
                npc_id=None,
                label=route,
                sublabel=kind.capitalize(),
                lng=lng,
                lat=lat,
                meta=meta,
            )
        )
    return points


def load_transport_points(places_path: Path) -> list[MapPointRecord]:
    """Read `Places.lua` from disk and parse transport terminals into `MapPointRecord`s.

    Args:
        places_path: Path to `OpenMap/Data/Forever/Places.lua`.

    Returns:
        List of `layer="transport"` :class:`MapPointRecord` items.
    """
    return parse_places_transports_lua(places_path.read_text(encoding="utf-8"))


def parse_lua_quoted_int_tables(lua_text: str) -> dict[str, dict[int, int]]:
    """Parse `ZoneDB.private.<name> = [[return { [k] = v, ... }]]` Lua string tables.

    Args:
        lua_text: Contents of a QuestieDB zone lookup Lua file.

    Returns:
        Mapping from table attribute name (for example `"areaIdToUiMapId"`) to `{int_key: int_value}`.
    """
    block_re = re.compile(
        r"ZoneDB\.private\.(\w+)\s*=\s*\[\[\s*return\s*\{(.*?)\}\s*\]\]",
        re.DOTALL,
    )
    tables: dict[str, dict[int, int]] = {}
    for match in block_re.finditer(lua_text):
        table_name = match.group(1)
        body = match.group(2)
        mapping: dict[int, int] = {}
        for line in body.splitlines():
            entry = _LUA_INT_ENTRY_RE.match(line)
            if entry:
                mapping[int(entry.group(1))] = int(entry.group(2))
        tables[table_name] = mapping
    return tables


@dataclass(frozen=True, slots=True)
class ZoneResolver:
    """Resolves QuestieDB `zoneId` (AreaID) values to WoW `UiMapID` values.

    Attributes:
        area_to_uimap: Merged `AreaID -> UiMapID` lookup (override entries take precedence).
        subzone_to_parent: Merged `SubAreaID -> ParentAreaID` lookup (override entries take precedence).
    """

    area_to_uimap: Mapping[int, int]
    subzone_to_parent: Mapping[int, int]

    def resolve_uimap_id(self, zone_id: int) -> int | None:
        """Resolve a QuestieDB `zone_id` to its `UiMapID`, following parent zones when needed.

        Returns `None` when the zone is unknown or explicitly suppressed (`uiMapId == 0`).

        Args:
            zone_id: QuestieDB zone/area ID from an NPC's `spawns` map.

        Returns:
            Positive `UiMapID`, or `None` if unmapped or suppressed.
        """
        current = zone_id
        visited: set[int] = set()
        for _ in range(_MAX_PARENT_CHAIN_DEPTH):
            if current in self.area_to_uimap:
                ui_map_id = self.area_to_uimap[current]
                return ui_map_id if ui_map_id > 0 else None
            visited.add(current)
            parent = self.subzone_to_parent.get(current)
            if parent is None or parent in visited:
                return None
            current = parent
        return None


def load_zone_resolver(area_to_uimap_path: Path, subzone_to_parent_path: Path) -> ZoneResolver:
    """Load QuestieDB Forever zone lookup Lua files into a :class:`ZoneResolver`.

    Args:
        area_to_uimap_path: Path to `QuestieDB/support/Forever/Zones/areaIdToUiMapId.lua`.
        subzone_to_parent_path: Path to `QuestieDB/support/Forever/Zones/subZoneToParentZone.lua`.

    Returns:
        Configured :class:`ZoneResolver` with overrides merged on top of base tables.
    """
    area_tables = parse_lua_quoted_int_tables(area_to_uimap_path.read_text(encoding="utf-8"))
    subzone_tables = parse_lua_quoted_int_tables(subzone_to_parent_path.read_text(encoding="utf-8"))

    area_to_uimap: dict[int, int] = dict(area_tables.get("areaIdToUiMapId", {}))
    area_to_uimap.update(area_tables.get("areaIdToUiMapIdOverride", {}))

    subzone_to_parent: dict[int, int] = dict(subzone_tables.get("subZoneToParentZone", {}))
    subzone_to_parent.update(subzone_tables.get("subZoneToParentZoneOverride", {}))

    return ZoneResolver(area_to_uimap=area_to_uimap, subzone_to_parent=subzone_to_parent)


def build_service_points(
    npcs: Sequence[NpcRecord],
    spawns_by_npc: Mapping[int, Mapping[int, Sequence[tuple[float, float]]]],
    zone_resolver: ZoneResolver,
    uimap_assignments: Mapping[int, UiMapAssignment],
    *,
    dedup_radius_yards: float = DEFAULT_SERVICE_DEDUP_YARDS,
) -> list[MapPointRecord]:
    """Convert QuestieDB service NPC spawns into deduplicated `layer="services"` map points.

    Only NPCs with `category == "service"` are emitted. Multiple spawn coordinates for the same NPC on the same
    continent within `dedup_radius_yards` of an already-kept spawn are collapsed into one point.

    Args:
        npcs: Decoded :class:`NpcRecord` list.
        spawns_by_npc: Mapping `npc_id -> {zone_id: [(x_pct, y_pct), ...]}`.
        zone_resolver: Resolver mapping QuestieDB `zone_id` to `UiMapID`.
        uimap_assignments: Mapping `ui_map_id -> UiMapAssignment` from `UiMapAssignment.db2`.
        dedup_radius_yards: Minimum distance in yards between kept spawns of the same NPC on one map.

    Returns:
        List of `layer="services"` :class:`MapPointRecord` items with icon keys matching `icons/index.json`.
    """
    points: list[MapPointRecord] = []
    radius_sq = dedup_radius_yards * dedup_radius_yards

    for npc in npcs:
        if npc.category != "service":
            continue
        npc_spawns = spawns_by_npc.get(npc.id)
        if not npc_spawns:
            continue

        service_kind = npc.service_kind or "vendor"
        icon = service_kind if service_kind in _VALID_SERVICE_ICONS else "vendor"
        kept_by_map: dict[int, list[tuple[float, float]]] = {}

        for zone_id, coord_list in npc_spawns.items():
            ui_map_id = zone_resolver.resolve_uimap_id(zone_id)
            if ui_map_id is None:
                continue
            assignment = uimap_assignments.get(ui_map_id)
            if assignment is None:
                continue
            if assignment.map_id not in _LAYOUT_MAP_IDS:
                continue

            kept_coords = kept_by_map.setdefault(assignment.map_id, [])
            for x_pct, y_pct in coord_list:
                if not (math.isfinite(x_pct) and math.isfinite(y_pct)):
                    continue
                if x_pct < 0.0 or x_pct > 100.0 or y_pct < 0.0 or y_pct > 100.0:
                    continue

                wow_x, wow_y = assignment.pct_to_wow_coords(x_pct, y_pct)
                is_duplicate = any(
                    (wow_x - prev_x) ** 2 + (wow_y - prev_y) ** 2 <= radius_sq for prev_x, prev_y in kept_coords
                )
                if is_duplicate:
                    continue

                lng_lat = wow_to_lng_lat(assignment.map_id, wow_x, wow_y)
                if lng_lat is None:
                    continue
                lng, lat = lng_lat
                kept_coords.append((wow_x, wow_y))

                points.append(
                    MapPointRecord(
                        layer="services",
                        kind=service_kind,
                        icon=icon,
                        map_id=assignment.map_id,
                        npc_id=npc.id,
                        label=npc.name,
                        sublabel=npc.subname,
                        lng=lng,
                        lat=lat,
                        meta={
                            "faction": npc.faction,
                            "zone_id": zone_id,
                            "ui_map_id": ui_map_id,
                        },
                    )
                )
    return points
