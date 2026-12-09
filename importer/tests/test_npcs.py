"""Unit tests for QuestieDB Forever NPC decoding and OpenMap classification."""

from __future__ import annotations

import base64
from pathlib import Path

from wowmap_import.npcs import (
    OPENMAP_ICON_MAP,
    NpcFlag,
    classify_npc,
    decode_cbor,
    decode_questiedb_value,
    parse_questiedb_toc,
)


def _cbor_uint(major: int, value: int) -> bytes:
    """Encode a CBOR unsigned integer header for tests."""
    prefix = major << 5
    if value < 24:
        return bytes([prefix | value])
    if value < 256:
        return bytes([prefix | 24, value])
    return bytes([prefix | 25]) + value.to_bytes(2, "big")


def _cbor_str(text: str) -> bytes:
    """Encode a CBOR UTF-8 text string for tests."""
    raw = text.encode("utf-8")
    return _cbor_uint(3, len(raw)) + raw


def test_classify_npc_services_and_flight_master() -> None:
    """Service flags and flight masters map to expected category, kind and icon."""
    assert classify_npc(100, NpcFlag.FLIGHT_MASTER, 0, None) == ("flight_master", None, "flight_master")
    assert classify_npc(6491, NpcFlag.NONE, 0, None) == ("service", "spirit", "spirit")
    assert classify_npc(101, NpcFlag.REPAIR | NpcFlag.VENDOR, 0, None) == ("service", "repair", "repair")
    assert classify_npc(102, NpcFlag.AUCTIONEER, 0, None) == ("service", "auctioneer", "auctioneer")
    assert classify_npc(103, NpcFlag.BANKER, 0, None) == ("service", "banker", "banker")
    assert classify_npc(104, NpcFlag.INNKEEPER, 0, None) == ("service", "innkeeper", "innkeeper")
    assert classify_npc(105, NpcFlag.STABLEMASTER, 0, None) == ("service", "stable", "stable")
    assert classify_npc(106, NpcFlag.BARBER, 0, None) == ("service", "barber", "barber")
    assert classify_npc(107, NpcFlag.TRANSMOGRIFIER, 0, None) == ("service", "transmogrifier", "transmogrifier")
    assert classify_npc(108, NpcFlag.VENDOR, 0, None) == ("service", "vendor", "vendor")
    assert classify_npc(109, NpcFlag.TRAINER, 0, "Warrior Trainer") == ("service", "class_trainer", "class_trainer")
    assert classify_npc(110, NpcFlag.TRAINER, 0, "Blacksmithing Trainer") == ("service", "prof_trainer", "prof_trainer")


def test_classify_npc_enemy_ranks() -> None:
    """Non-service NPCs classify by rank for future elite/normal layers."""
    assert classify_npc(200, NpcFlag.NONE, 0, None) == ("normal", None, "normal")
    assert classify_npc(201, NpcFlag.NONE, 1, None) == ("elite", None, "elite")
    assert classify_npc(202, NpcFlag.NONE, 2, None) == ("rare_elite", None, "rare_elite")
    assert classify_npc(203, NpcFlag.NONE, 3, None) == ("boss", None, "boss")
    assert classify_npc(204, NpcFlag.NONE, 4, None) == ("rare", None, "rare")


def test_decode_cbor_and_parse_toc(tmp_path: Path) -> None:
    """CBOR decoder and TOC parser reassemble ~ chunks and classify NPCs."""
    # 15-element CBOR array matching QuestieDB npcMeta indices
    items = [
        _cbor_str("Brother Danil"),
        _cbor_uint(0, 100),
        _cbor_uint(0, 100),
        _cbor_uint(0, 5),
        _cbor_uint(0, 5),
        _cbor_uint(0, 0),  # rank
        b"\xf6",  # null spawns
        b"\xf6",  # null waypoints
        _cbor_uint(0, 12),  # zoneID
        b"\xf6",
        b"\xf6",
        _cbor_uint(0, 1),
        _cbor_str("A"),  # friendlyToFaction
        _cbor_str("General Goods"),  # subName
        _cbor_uint(0, int(NpcFlag.VENDOR)),  # npcFlags
    ]
    cbor_bytes = _cbor_uint(4, len(items)) + b"".join(items)
    assert isinstance(decode_cbor(cbor_bytes), list)

    b64 = base64.b64encode(cbor_bytes).decode("ascii")
    assert isinstance(decode_questiedb_value(b64), list)

    mid = len(b64) // 2
    toc = tmp_path / "QuestieDB_Forever.toc"
    toc.write_text(
        f"## X-Npc-152-S: {b64[:mid]}\n## X-Npc-152-S: ~{b64[mid:]}\n",
        encoding="utf-8",
    )

    records = parse_questiedb_toc(toc)
    assert len(records) == 1
    rec = records[0]
    assert rec.id == 152
    assert rec.name == "Brother Danil"
    assert rec.faction == "alliance"
    assert rec.category == "service"
    assert rec.service_kind == "vendor"
    assert rec.service_kind in OPENMAP_ICON_MAP
