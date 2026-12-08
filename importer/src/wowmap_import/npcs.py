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

_TOC_NPC_RE = re.compile(r"^##\s*X-Npc-(\d+)-S:\s*(.*)$")
_SPIRIT_HEALER_NPC_ID = 6491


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


def _normalize_faction(friendly: object) -> str:
    """Map QuestieDB ``friendlyToFaction`` code to ``alliance | horde | neutral``."""
    if friendly == "A":
        return "alliance"
    if friendly == "H":
        return "horde"
    return "neutral"


def parse_questiedb_toc(toc_path: Path) -> list[NpcRecord]:
    """Parse ``X-Npc-<id>-S`` entries from a ``QuestieDB_Forever.toc`` file.

    Args:
        toc_path: Path to ``QuestieDB_Forever.toc``.

    Returns:
        List of decoded :class:`NpcRecord` entries.
    """
    raw_chunks: dict[int, list[str]] = {}
    with toc_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            match = _TOC_NPC_RE.match(line.rstrip("\r\n"))
            if not match:
                continue
            npc_id = int(match.group(1))
            chunk = match.group(2).lstrip("~")
            raw_chunks.setdefault(npc_id, []).append(chunk)

    records: list[NpcRecord] = []
    for npc_id, chunks in raw_chunks.items():
        decoded = decode_questiedb_value("".join(chunks))
        if not isinstance(decoded, list) or len(decoded) < 15:
            continue
        name = str(decoded[0] or f"NPC {npc_id}")
        rank = int(decoded[5] or 0) if isinstance(decoded[5], int) else 0
        faction = _normalize_faction(decoded[12])
        subname = str(decoded[13]) if decoded[13] else None
        npc_flags = int(decoded[14] or 0) if isinstance(decoded[14], int) else 0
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
    """Decode QuestieDB Forever NPCs and optionally upsert them into Postgres.

    Args:
        settings: Importer runtime settings.
        write_db: Whether to write decoded NPCs into Postgres.
        include_enemies: Whether to include non-service/non-flight-master NPCs.

    Returns:
        Summary counters dictionary.

    Raises:
        FileNotFoundError: If ``QuestieDB_Forever.toc`` is not found under ``settings.wow_root``.
    """
    toc_path = settings.wow_root / "Interface" / "AddOns" / "QuestieDB" / "QuestieDB_Forever.toc"
    if not toc_path.is_file():
        raise FileNotFoundError(f"QuestieDB_Forever.toc not found at {toc_path}")

    all_npcs = parse_questiedb_toc(toc_path)
    selected = (
        all_npcs
        if include_enemies
        else [n for n in all_npcs if n.category in ("service", "flight_master")]
    )

    upserted = 0
    if write_db and settings.database_url:
        upserted, _ = upsert_npcs_and_points(settings.database_url, selected, ())

    logging.getLogger(__name__).info("npcs.summary decoded=%d selected=%d upserted=%d", len(all_npcs), len(selected), upserted)
    return {"decoded": len(all_npcs), "selected": len(selected), "upserted": upserted}
