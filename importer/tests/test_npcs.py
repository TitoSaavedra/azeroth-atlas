"""Unit tests for QuestieDB Forever NPC decoding and OpenMap classification."""

from __future__ import annotations

import base64
from pathlib import Path
import struct
from unittest.mock import MagicMock, patch

from wowmap_import.npcs import (
    OPENMAP_ICON_MAP,
    MapPointRecord,
    NpcFlag,
    NpcRecord,
    classify_npc,
    decode_cbor,
    decode_questiedb_value,
    parse_questiedb_toc,
    parse_questiedb_toc_with_spawns,
    resolve_addon_path,
    run_npcs_import,
    upsert_npcs_and_points,
)
from wowmap_import.settings import Settings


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


def _cbor_bytes(text: str) -> bytes:
    """Encode a CBOR byte string (major type 2) matching QuestieDB Forever Lua serialization."""
    raw = text.encode("utf-8")
    return _cbor_uint(2, len(raw)) + raw


def _cbor_f16(value: float) -> bytes:
    """Encode an IEEE 754 float16 CBOR value (major 7, add_info 25)."""
    return b"\xf9" + struct.pack(">e", value)


def test_parse_toc_sparse_dict_bytes_and_split_spawns(tmp_path: Path) -> None:
    """TOC parser handles sparse 1-based CBOR dicts, byte strings, float16, and ~2~ split spawns."""
    # Sparse 1-based map: {1: b"Corina Steele", 13: b"A", 14: b"Weaponsmith", 15: REPAIR|VENDOR}
    npc_map = (
        _cbor_uint(5, 4)
        + _cbor_uint(0, 1)
        + _cbor_bytes("Corina Steele")
        + _cbor_uint(0, 13)
        + _cbor_bytes("A")
        + _cbor_uint(0, 14)
        + _cbor_bytes("Weaponsmith")
        + _cbor_uint(0, 15)
        + _cbor_uint(0, int(NpcFlag.REPAIR | NpcFlag.VENDOR))
    )
    # Spawns map: {12: [[41.5, 65.5]]} using float16
    spawns_map = (
        _cbor_uint(5, 1)
        + _cbor_uint(0, 12)
        + _cbor_uint(4, 1)
        + _cbor_uint(4, 2)
        + _cbor_f16(41.5)
        + _cbor_f16(65.5)
    )
    npc_b64 = base64.b64encode(npc_map).decode("ascii")
    spawns_b64 = base64.b64encode(spawns_map).decode("ascii")
    mid = len(spawns_b64) // 2

    toc = tmp_path / "QuestieDB_Forever.toc"
    toc.write_text(
        "\n".join(
            [
                "## X-Npc-54-7: ~2~",
                f"## X-Npc-54-7-1: {spawns_b64[:mid]}",
                f"## X-Npc-54-7-2: {spawns_b64[mid:]}",
                f"## X-Npc-54-S: {npc_b64}",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    records, spawns = parse_questiedb_toc_with_spawns(toc)
    assert len(records) == 1
    rec = records[0]
    assert rec.id == 54
    assert rec.name == "Corina Steele"
    assert rec.subname == "Weaponsmith"
    assert rec.faction == "alliance"
    assert rec.category == "service"
    assert rec.service_kind == "repair"
    assert spawns == {54: {12: [(41.5, 65.5)]}}


def test_resolve_addon_path_prefers_forever_over_root_fallback(tmp_path: Path) -> None:
    """`resolve_addon_path` checks `_forever_/Interface/AddOns` first and falls back to `Interface/AddOns`."""
    root_toc = tmp_path / "Interface" / "AddOns" / "QuestieDB" / "QuestieDB_Forever.toc"
    root_toc.parent.mkdir(parents=True)
    root_toc.write_text("", encoding="utf-8")
    assert resolve_addon_path(tmp_path, "QuestieDB", "QuestieDB_Forever.toc") == root_toc

    forever_toc = tmp_path / "_forever_" / "Interface" / "AddOns" / "QuestieDB" / "QuestieDB_Forever.toc"
    forever_toc.parent.mkdir(parents=True)
    forever_toc.write_text("", encoding="utf-8")
    assert resolve_addon_path(tmp_path, "QuestieDB", "QuestieDB_Forever.toc") == forever_toc


def test_upsert_npcs_and_points_deletes_imported_layers_and_preserves_user() -> None:
    """`upsert_npcs_and_points` deletes only distinct non-user layers inside the same transaction."""
    mock_cur = MagicMock()
    mock_cur.fetchone.return_value = (True,)
    mock_conn = MagicMock()
    mock_conn.__enter__.return_value = mock_conn
    mock_conn.cursor.return_value.__enter__.return_value = mock_cur

    npcs = [NpcRecord(1, "Test Vendor", None, "alliance", "service", "vendor", 0, int(NpcFlag.VENDOR))]
    points = [
        MapPointRecord("flights", "flight_master", "flight_alliance", 0, None, "Stormwind", None, 10.0, 20.0, {}),
        MapPointRecord("services", "vendor", "vendor", 0, 1, "Test Vendor", None, 10.0, 20.0, {}),
        MapPointRecord("user", "pin", "user", 0, None, "My Pin", None, 10.0, 20.0, {}),
    ]

    with patch("wowmap_import.npcs.psycopg.connect", return_value=mock_conn):
        npcs_count, pts_count = upsert_npcs_and_points("postgresql://test", npcs, points)

    assert npcs_count == 1
    assert pts_count == 3
    execute_calls = [call.args for call in mock_cur.execute.call_args_list]
    assert ("DELETE FROM map_points WHERE layer = ANY(%s)", (["flights", "services"],)) in execute_calls
    mock_conn.commit.assert_called_once()


def test_run_npcs_import_reads_forever_addons_dry_run(tmp_path: Path) -> None:
    """`run_npcs_import` resolves `_forever_` addons and returns counts for NPCs, flights, and transports."""
    addons = tmp_path / "_forever_" / "Interface" / "AddOns"
    toc = addons / "QuestieDB" / "QuestieDB_Forever.toc"
    toc.parent.mkdir(parents=True)
    npc_map = (
        _cbor_uint(5, 3)
        + _cbor_uint(0, 1)
        + _cbor_bytes("Test Vendor")
        + _cbor_uint(0, 13)
        + _cbor_bytes("A")
        + _cbor_uint(0, 15)
        + _cbor_uint(0, int(NpcFlag.VENDOR))
    )
    toc.write_text(f"## X-Npc-10-S: {base64.b64encode(npc_map).decode('ascii')}\n", encoding="utf-8")

    openmap = addons / "OpenMap" / "Data" / "Forever"
    openmap.mkdir(parents=True)
    (openmap / "FlightData.lua").write_text(
        'ns.MapFlights = {\n  nodes = {\n    [2] = { "Stormwind, Elwynn", 0, -8832.8, 478.6, 1 },\n  },\n}\n',
        encoding="utf-8",
    )
    (openmap / "Places.lua").write_text(
        'ns.MapPlaces = {\n  transports = {\n    { "boat", "Booty Bay - Ratchet", 1, -1005.6, -3841.6, 0, -14277.7, 582.9 },\n  },\n}\n',
        encoding="utf-8",
    )

    settings = Settings(
        wow_root=tmp_path,
        wow_product="wowf",
        tiles_dir=tmp_path / "tiles",
        cache_dir=tmp_path / "cache",
        database_url=None,
    )
    summary = run_npcs_import(settings, write_db=False)
    assert summary == {
        "decoded": 1,
        "selected": 1,
        "upserted": 0,
        "flights": 1,
        "transports": 1,
        "services": 0,
        "points_inserted": 0,
    }
