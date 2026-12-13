"""QuestieDB Forever NPC decoder, OpenMap icon mapper and Postgres importer."""

from __future__ import annotations

import base64
from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntFlag
import json
import logging
from pathlib import Path
import re
import struct

import psycopg

from .maps_db import MigrationMissingError
from .settings import Settings
from .world import LAYOUT
from . import telemetry


class NpcFlag(IntFlag):
    """Bitmask of WoW / QuestieDB Forever NPC service flags."""

    NONE = 0
    GOSSIP = 1
    QUEST_GIVER = 2
    VENDOR = 4
    FLIGHT_MASTER = 8
    TRAINER = 16
    SPIRIT_HEALER = 32
    SPIRIT_GUIDE = 64
    INNKEEPER = 128
    BANKER = 256
    PETITIONER = 512
    TABARD_DESIGNER = 1024
    BATTLEMASTER = 2048
    AUCTIONEER = 4096
    STABLEMASTER = 8192
    REPAIR = 16384
    BARBER = 33554432
    TRANSMOGRIFIER = 536870912


OPENMAP_ICON_MAP: dict[str, str] = {
    "vendor": r"Interface\GossipFrame\VendorGossipIcon",
    "repair": r"Interface\Minimap\Tracking\Repair",
    "innkeeper": r"Interface\Minimap\Tracking\Innkeeper",
    "banker": r"Interface\Minimap\Tracking\Banker",
    "mailbox": r"Interface\Minimap\Tracking\Mailbox",
    "auctioneer": r"Interface\Minimap\Tracking\Auctioneer",
    "stable": r"Interface\Minimap\Tracking\StableMaster",
    "class_trainer": r"Interface\Minimap\Tracking\Class",
    "prof_trainer": r"Interface\Minimap\Tracking\Profession",
    "spirit": r"Interface\Minimap\ObjectIcons",
    "flight_master": r"Interface\Minimap\Tracking\FlightMaster",
    "barber": r"Interface\Minimap\Tracking\Barbershop",
    "transmogrifier": r"Interface\Minimap\Tracking\Transmogrifier",
    "rare": r"Interface\TargetingFrame\UI-RaidTargetingIcon_8",
    "rare_elite": r"Interface\TargetingFrame\UI-RaidTargetingIcon_8",
    "elite": r"Interface\TargetingFrame\UI-RaidTargetingIcon_1",
    "boss": r"Interface\TargetingFrame\UI-TargetingFrame-Skull",
    "normal": r"Interface\Minimap\ObjectIcons",
}

_SERVICE_PRIORITY: tuple[tuple[NpcFlag, str], ...] = (
    (NpcFlag.REPAIR, "repair"),
    (NpcFlag.AUCTIONEER, "auctioneer"),
    (NpcFlag.BANKER, "banker"),
    (NpcFlag.INNKEEPER, "innkeeper"),
    (NpcFlag.STABLEMASTER, "stable"),
    (NpcFlag.BARBER, "barber"),
    (NpcFlag.TRANSMOGRIFIER, "transmogrifier"),
    (NpcFlag.VENDOR, "vendor"),
)

_RANK_TO_CATEGORY: dict[int, str] = {
    0: "normal",
    1: "elite",
    2: "rare_elite",
    3: "boss",
    4: "rare",
}

_CLASS_TRAINER_KEYWORDS = (
    "warrior",
    "paladin",
    "hunter",
    "rogue",
    "priest",
    "shaman",
    "mage",
    "warlock",
    "druid",
)

_TOC_NPC_RE = re.compile(r"^##\s*X-Npc-(\d+)-S(?:-(\d+))?:\s*(.*)$")
_TOC_NPC_SPAWNS_RE = re.compile(r"^##\s*X-Npc-(\d+)-7(?:-(\d+))?:\s*(.*)$")
_CHUNK_COUNT_RE = re.compile(r"^~\d+~$")
_SPIRIT_HEALER_NPC_ID = 6491
_LAYOUT_MAP_IDS: frozenset[int] = frozenset(p.map_id for p in LAYOUT)


def resolve_addon_path(wow_root: Path, *parts: str) -> Path:
    """Resolve an addon file under `wow_root`, preferring `_forever_/Interface/AddOns`.

    Checks `<wow_root>/_forever_/Interface/AddOns/<parts>` first and falls back to
    `<wow_root>/Interface/AddOns/<parts>` when the `_forever_` copy does not exist.

    Args:
        wow_root: WoW installation root directory.
        *parts: Relative path components inside `Interface/AddOns`.

    Returns:
        Resolved path to the addon file (may not exist if neither location contains it).
    """
    forever_path = wow_root.joinpath("_forever_", "Interface", "AddOns", *parts)
    if forever_path.exists():
        return forever_path
    return wow_root.joinpath("Interface", "AddOns", *parts)


@dataclass(frozen=True, slots=True)
class NpcRecord:
    """Typed NPC metadata decoded from QuestieDB Forever."""

    id: int
    name: str
    subname: str | None
    faction: str
    category: str
    service_kind: str | None
    rank: int
    npc_flags: int


@dataclass(frozen=True, slots=True)
class MapPointRecord:
    """Decoupled spatial point ready to upsert into ``map_points``."""

    layer: str
    kind: str
    icon: str
    map_id: int
    npc_id: int | None
    label: str
    sublabel: str | None
    lng: float
    lat: float
    meta: dict[str, object]


def classify_npc(
    npc_id: int,
    npc_flags: int,
    rank: int,
    subname: str | None,
) -> tuple[str, str | None, str]:
    """Classify an NPC into ``(category, service_kind, icon)``.

    Args:
        npc_id: Creature entry ID.
        npc_flags: Bitmask of :class:`NpcFlag` values.
        rank: Creature rank (`0` normal, `1` elite, `2` rare elite, `3` boss, `4` rare).
        subname: Optional NPC subname/title used to distinguish class vs profession trainers.

    Returns:
        Tuple of ``(category, service_kind, icon_key)``.
    """
    if npc_flags & NpcFlag.FLIGHT_MASTER:
        return ("flight_master", None, "flight_master")

    if npc_id == _SPIRIT_HEALER_NPC_ID or (npc_flags & (NpcFlag.SPIRIT_HEALER | NpcFlag.SPIRIT_GUIDE)):
        return ("service", "spirit", "spirit")

    for flag, service_kind in _SERVICE_PRIORITY:
        if npc_flags & flag:
            return ("service", service_kind, service_kind)

    if npc_flags & NpcFlag.TRAINER:
        lowered = (subname or "").lower()
        is_class = any(kw in lowered for kw in _CLASS_TRAINER_KEYWORDS)
        trainer_kind = "class_trainer" if is_class else "prof_trainer"
        return ("service", trainer_kind, trainer_kind)

    category = _RANK_TO_CATEGORY.get(rank, "normal")
    return (category, None, category)


def _read_cbor_uint(data: bytes, offset: int, add_info: int) -> tuple[int, int]:
    """Read a CBOR unsigned integer argument starting at ``offset``."""
    if add_info < 24:
        return add_info, offset
    if add_info == 24:
        return data[offset], offset + 1
    if add_info == 25:
        return struct.unpack_from(">H", data, offset)[0], offset + 2
    if add_info == 26:
        return struct.unpack_from(">I", data, offset)[0], offset + 4
    if add_info == 27:
        return struct.unpack_from(">Q", data, offset)[0], offset + 8
    raise ValueError(f"Unsupported CBOR integer additional info: {add_info}")


def _decode_cbor_item(data: bytes, offset: int) -> tuple[object, int]:
    """Decode a single CBOR item from ``data`` starting at ``offset``."""
    if offset >= len(data):
        raise ValueError("Unexpected end of CBOR payload")

    initial = data[offset]
    offset += 1
    major = initial >> 5
    add_info = initial & 0x1F

    if major == 0:
        return _read_cbor_uint(data, offset, add_info)
    if major == 1:
        val, next_off = _read_cbor_uint(data, offset, add_info)
        return -1 - val, next_off
    if major == 2:
        length, next_off = _read_cbor_uint(data, offset, add_info)
        return data[next_off : next_off + length], next_off + length
    if major == 3:
        length, next_off = _read_cbor_uint(data, offset, add_info)
        return data[next_off : next_off + length].decode("utf-8"), next_off + length
    if major == 4:
        length, next_off = _read_cbor_uint(data, offset, add_info)
        items: list[object] = []
        for _ in range(length):
            item, next_off = _decode_cbor_item(data, next_off)
            items.append(item)
        return items, next_off
    if major == 5:
        length, next_off = _read_cbor_uint(data, offset, add_info)
        mapping: dict[object, object] = {}
        for _ in range(length):
            key, next_off = _decode_cbor_item(data, next_off)
            val, next_off = _decode_cbor_item(data, next_off)
            mapping[key] = val
        return mapping, next_off
    if major == 7:
        if add_info == 20:
            return False, offset
        if add_info == 21:
            return True, offset
        if add_info in (22, 23):
            return None, offset
        if add_info == 25:
            return struct.unpack_from(">e", data, offset)[0], offset + 2
        if add_info == 26:
            return struct.unpack_from(">f", data, offset)[0], offset + 4
        if add_info == 27:
            return struct.unpack_from(">d", data, offset)[0], offset + 8

    raise ValueError(f"Unsupported CBOR major={major} add_info={add_info}")


def decode_cbor(data: bytes) -> object:
    """Decode a CBOR byte payload into Python primitives.

    Args:
        data: Raw CBOR bytes.

    Returns:
        Decoded Python object.

    Raises:
        ValueError: If the payload is truncated or uses unsupported CBOR types.
    """
    value, _ = _decode_cbor_item(data, 0)
    return value


def decode_questiedb_value(payload: str) -> object:
    """Decode a base64-encoded CBOR string from ``QuestieDB_Forever.toc``.

    Args:
        payload: Base64 string (with ``~`` chunk markers already stripped).

    Returns:
        Decoded Python object.
    """
    raw = base64.b64decode(payload)
    return decode_cbor(raw)


def _decode_cbor_text(value: object) -> str | None:
    """Convert a decoded CBOR text or byte string to Python `str`.

    QuestieDB Forever serializes Lua strings as CBOR byte strings (major type 2), while synthetic
    fixtures may use CBOR text strings (major type 3).

    Args:
        value: Decoded CBOR item.

    Returns:
        Decoded UTF-8 string, or `None` when `value` is `None` or empty.
    """
    if value is None:
        return None
    if isinstance(value, bytes):
        text = value.decode("utf-8", errors="replace")
        return text if text else None
    text = str(value)
    return text if text else None


def _extract_cbor_field(decoded: object, index_0: int) -> object:
    """Read a QuestieDB field by 0-based index from either a dense CBOR list or sparse 1-based CBOR map.

    Args:
        decoded: Decoded CBOR NPC record (`list` or `dict`).
        index_0: Zero-based field index (`0` = name, `5` = rank, `6` = spawns, `12` = faction,
            `13` = subname, `14` = npcFlags).

    Returns:
        Field value, or `None` if absent.
    """
    if isinstance(decoded, list):
        return decoded[index_0] if index_0 < len(decoded) else None
    if isinstance(decoded, dict):
        return decoded.get(index_0 + 1)
    return None


def _normalize_faction(friendly: object) -> str:
    """Map QuestieDB `friendlyToFaction` code to `alliance | horde | neutral`.

    Args:
        friendly: Decoded CBOR value (`b"A"`, `"A"`, `b"H"`, `"H"`, `b"AH"`, or `None`).

    Returns:
        Normalized faction string (`"alliance"`, `"horde"`, or `"neutral"`).
    """
    code = _decode_cbor_text(friendly)
    if code == "A":
        return "alliance"
    if code == "H":
        return "horde"
    return "neutral"


def _parse_spawns_table(raw: object) -> dict[int, list[tuple[float, float]]]:
    """Normalize a decoded QuestieDB spawns structure into `{zone_id: [(x_pct, y_pct), ...]}`.

    Args:
        raw: Decoded CBOR spawns value (expected `dict[int, list[list[float]]]`).

    Returns:
        Cleaned mapping of integer `zone_id` to `(x_pct, y_pct)` float tuples.
    """
    if not isinstance(raw, dict):
        return {}
    result: dict[int, list[tuple[float, float]]] = {}
    for zone_key, coord_entries in raw.items():
        if not isinstance(zone_key, int) or not isinstance(coord_entries, list):
            continue
        coords: list[tuple[float, float]] = []
        for pair in coord_entries:
            if not isinstance(pair, list) or len(pair) < 2:
                continue
            raw_x, raw_y = pair[0], pair[1]
            if isinstance(raw_x, (int, float)) and isinstance(raw_y, (int, float)):
                coords.append((float(raw_x), float(raw_y)))
        if coords:
            result[zone_key] = coords
    return result


def parse_questiedb_toc_with_spawns(
    toc_path: Path,
) -> tuple[list[NpcRecord], dict[int, dict[int, list[tuple[float, float]]]]]:
    """Parse `X-Npc-<id>-S` metadata and `X-Npc-<id>-7` spawn tables from `QuestieDB_Forever.toc`.

    Supports both dense CBOR arrays and sparse 1-based CBOR maps, CBOR byte/text strings, and both
    split `X-Npc-<id>-7` spawn entries and inline index-6 spawns.

    Args:
        toc_path: Path to `QuestieDB_Forever.toc`.

    Returns:
        Tuple `(records, spawns_by_npc)` where `records` is the list of :class:`NpcRecord` entries and
        `spawns_by_npc` maps `npc_id -> {zone_id: [(x_pct, y_pct), ...]}`.
    """
    raw_chunks: dict[int, list[tuple[int, str]]] = {}
    raw_spawn_chunks: dict[int, list[tuple[int, str]]] = {}
    with toc_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            stripped = line.rstrip("\r\n")
            match = _TOC_NPC_RE.match(stripped)
            if match:
                payload = match.group(3).strip()
                if _CHUNK_COUNT_RE.match(payload):
                    continue
                npc_id = int(match.group(1))
                part_idx = int(match.group(2)) if match.group(2) is not None else len(raw_chunks.get(npc_id, ()))
                raw_chunks.setdefault(npc_id, []).append((part_idx, payload.lstrip("~")))
                continue
            spawn_match = _TOC_NPC_SPAWNS_RE.match(stripped)
            if spawn_match:
                payload = spawn_match.group(3).strip()
                if _CHUNK_COUNT_RE.match(payload):
                    continue
                npc_id = int(spawn_match.group(1))
                part_idx = (
                    int(spawn_match.group(2))
                    if spawn_match.group(2) is not None
                    else len(raw_spawn_chunks.get(npc_id, ()))
                )
                raw_spawn_chunks.setdefault(npc_id, []).append((part_idx, payload.lstrip("~")))

    records: list[NpcRecord] = []
    spawns_by_npc: dict[int, dict[int, list[tuple[float, float]]]] = {}
    for npc_id, indexed_chunks in raw_chunks.items():
        indexed_chunks.sort(key=lambda item: item[0])
        decoded = decode_questiedb_value("".join(chunk for _, chunk in indexed_chunks))
        if not isinstance(decoded, (list, dict)):
            continue
        name = _decode_cbor_text(_extract_cbor_field(decoded, 0)) or f"NPC {npc_id}"
        raw_rank = _extract_cbor_field(decoded, 5)
        rank = int(raw_rank) if isinstance(raw_rank, int) else 0
        faction = _normalize_faction(_extract_cbor_field(decoded, 12))
        subname = _decode_cbor_text(_extract_cbor_field(decoded, 13))
        raw_flags = _extract_cbor_field(decoded, 14)
        npc_flags = int(raw_flags) if isinstance(raw_flags, int) else 0
        category, service_kind, _ = classify_npc(npc_id, npc_flags, rank, subname)
        records.append(
            NpcRecord(
                id=npc_id,
                name=name,
                subname=subname,
                faction=faction,
                category=category,
                service_kind=service_kind,
                rank=rank,
                npc_flags=npc_flags,
            )
        )

        if npc_id in raw_spawn_chunks:
            spawn_parts = sorted(raw_spawn_chunks[npc_id], key=lambda item: item[0])
            raw_spawns = decode_questiedb_value("".join(chunk for _, chunk in spawn_parts))
        else:
            raw_spawns = _extract_cbor_field(decoded, 6)
        parsed_spawns = _parse_spawns_table(raw_spawns)
        if parsed_spawns:
            spawns_by_npc[npc_id] = parsed_spawns

    return (records, spawns_by_npc)


def parse_questiedb_toc(toc_path: Path) -> list[NpcRecord]:
    """Parse `X-Npc-<id>-S` entries from a `QuestieDB_Forever.toc` file.

    Args:
        toc_path: Path to `QuestieDB_Forever.toc`.

    Returns:
        List of decoded :class:`NpcRecord` entries.
    """
    records, _ = parse_questiedb_toc_with_spawns(toc_path)
    return records


def upsert_npcs_and_points(
    database_url: str,
    npcs: Sequence[NpcRecord],
    points: Sequence[MapPointRecord],
) -> tuple[int, int]:
    """Upsert NPCs and spatial map points into Postgres.

    Args:
        database_url: Postgres connection string.
        npcs: Sequence of :class:`NpcRecord` rows.
        points: Sequence of :class:`MapPointRecord` rows.

    Returns:
        Tuple of ``(npcs_upserted, points_inserted)``.

    Raises:
        MigrationMissingError: If ``public.npcs`` or ``public.map_points`` does not exist.
    """
    with psycopg.connect(database_url, connect_timeout=10) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.npcs') IS NOT NULL AND to_regclass('public.map_points') IS NOT NULL")
            row = cur.fetchone()
            if not row or not row[0]:
                raise MigrationMissingError("npcs/map_points tables missing; run DB migrations first.")

            if npcs:
                cur.executemany(
                    """
                    INSERT INTO npcs (id, name, subname, faction, category, service_kind, rank, npc_flags, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, now())
                    ON CONFLICT (id) DO UPDATE SET
                        name = EXCLUDED.name,
                        subname = EXCLUDED.subname,
                        faction = EXCLUDED.faction,
                        category = EXCLUDED.category,
                        service_kind = EXCLUDED.service_kind,
                        rank = EXCLUDED.rank,
                        npc_flags = EXCLUDED.npc_flags,
                        updated_at = now()
                    """,
                    [
                        (n.id, n.name, n.subname, n.faction, n.category, n.service_kind, n.rank, n.npc_flags)
                        for n in npcs
                    ],
                )

            if points:
                imported_layers = sorted({p.layer for p in points if p.layer != "user"})
                if imported_layers:
                    cur.execute("DELETE FROM map_points WHERE layer = ANY(%s)", (imported_layers,))
                cur.executemany(
                    """
                    INSERT INTO map_points (layer, kind, icon, map_id, npc_id, label, sublabel, meta, geom, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, ST_SetSRID(ST_MakePoint(%s, %s), 4326), now())
                    """,
                    [
                        (
                            p.layer,
                            p.kind,
                            p.icon,
                            p.map_id,
                            p.npc_id,
                            p.label,
                            p.sublabel,
                            json.dumps(p.meta),
                            p.lng,
                            p.lat,
                        )
                        for p in points
                    ],
                )
        conn.commit()
    return (len(npcs), len(points))


def run_npcs_import(
    settings: Settings,
    *,
    write_db: bool = True,
    include_enemies: bool = False,
) -> dict[str, int]:
    """Decode QuestieDB Forever NPCs and spatial map points and optionally upsert them into Postgres.

    Decodes NPC metadata and service spawns from `QuestieDB_Forever.toc` (using `UiMapAssignment.db2` from
    local read-only CASC), flight nodes from `OpenMap/Data/Forever/FlightData.lua`, and transport terminals
    from `OpenMap/Data/Forever/Places.lua`.

    Args:
        settings: Importer runtime settings.
        write_db: Whether to write decoded NPCs and points into Postgres.
        include_enemies: Whether to include non-service/non-flight-master NPCs.

    Returns:
        Summary counters dictionary (`decoded`, `selected`, `upserted`, `flights`, `transports`,
        `services`, `points_inserted`).

    Raises:
        FileNotFoundError: If `QuestieDB_Forever.toc` is not found under `settings.wow_root`.
    """
    from wowread.db2 import load_uimap_assignments

    from .points import (
        build_service_points,
        load_flight_points,
        load_transport_points,
        load_zone_resolver,
    )

    logger = logging.getLogger(__name__)
    toc_path = resolve_addon_path(settings.wow_root, "QuestieDB", "QuestieDB_Forever.toc")
    if not toc_path.is_file():
        raise FileNotFoundError(f"QuestieDB_Forever.toc not found at {toc_path}")

    all_npcs, spawns_by_npc = parse_questiedb_toc_with_spawns(toc_path)
    selected = (
        all_npcs
        if include_enemies
        else [n for n in all_npcs if n.category in ("service", "flight_master")]
    )

    flight_points: list[MapPointRecord] = []
    flight_path = resolve_addon_path(settings.wow_root, "OpenMap", "Data", "Forever", "FlightData.lua")
    if flight_path.is_file():
        flight_points = load_flight_points(flight_path)
    else:
        logger.warning("npcs.flights_missing path=%s", flight_path)

    transport_points: list[MapPointRecord] = []
    places_path = resolve_addon_path(settings.wow_root, "OpenMap", "Data", "Forever", "Places.lua")
    if places_path.is_file():
        transport_points = load_transport_points(places_path)
    else:
        logger.warning("npcs.places_missing path=%s", places_path)

    service_points: list[MapPointRecord] = []
    area_map_path = resolve_addon_path(
        settings.wow_root, "QuestieDB", "support", "Forever", "Zones", "areaIdToUiMapId.lua"
    )
    subzone_path = resolve_addon_path(
        settings.wow_root, "QuestieDB", "support", "Forever", "Zones", "subZoneToParentZone.lua"
    )
    has_casc = (settings.wow_root / ".build.info").is_file()
    if area_map_path.is_file() and subzone_path.is_file() and has_casc:
        zone_resolver = load_zone_resolver(area_map_path, subzone_path)
        uimap_assignments = load_uimap_assignments(
            settings.wow_root,
            product=settings.wow_product,
            allowed_map_ids=_LAYOUT_MAP_IDS,
        )
        service_points = build_service_points(selected, spawns_by_npc, zone_resolver, uimap_assignments)
    else:
        logger.warning(
            "npcs.services_skipped area_map=%s subzone=%s casc=%s",
            area_map_path.is_file(),
            subzone_path.is_file(),
            has_casc,
        )

    all_points: list[MapPointRecord] = [*flight_points, *transport_points, *service_points]

    upserted = 0
    points_inserted = 0
    if write_db and settings.database_url:
        upserted, points_inserted = upsert_npcs_and_points(settings.database_url, selected, all_points)

    logger.info(
        "npcs.summary decoded=%d selected=%d upserted=%d flights=%d transports=%d services=%d points_inserted=%d",
        len(all_npcs),
        len(selected),
        upserted,
        len(flight_points),
        len(transport_points),
        len(service_points),
        points_inserted,
    )
    return {
        "decoded": len(all_npcs),
        "selected": len(selected),
        "upserted": upserted,
        "flights": len(flight_points),
        "transports": len(transport_points),
        "services": len(service_points),
        "points_inserted": points_inserted,
    }
