"""World layout: the offsets of our table, the overlap and grid checks, and the ADT to world cell math.

Pure arithmetic on synthetic placements. The real offsets are checked against the footprints recorded from the client.
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

import pytest
from builders import maid_payload, wdt_chunk

from wowmap_import import telemetry
from wowmap_import.maps import KNOWN_MAPS, wdt_fdid
from wowmap_import.settings import Settings
from wowmap_import.terrain import TerrainStats, _plan_tiles, run_liquids
from wowmap_import.world import (
    LAYOUT,
    WORLD_SIZE_ADT,
    Footprint,
    LayoutError,
    Placement,
    placement_of,
    validate_layout,
    world_cell,
)
from wowread.listfile import Listfile
from wowread.wdt import maid_index


def _placement(map_id: int, world_x: int, world_y: int, footprint: Footprint) -> Placement:
    """Build a placement from plain numbers, for the layout tests.

    Args:
        map_id: Map id.
        world_x: World column of the ADT (0, 0).
        world_y: World row of the ADT (0, 0).
        footprint: The recorded ADT bounds.

    Returns:
        The placement."""
    return Placement(map_id=map_id, world_x=world_x, world_y=world_y, footprint=footprint)


SQUARE = Footprint(min_x=0, max_x=9, min_y=0, max_y=9)


def test_the_layout_covers_every_known_map_and_nothing_else() -> None:
    assert {placement.map_id for placement in LAYOUT} == set(KNOWN_MAPS) == {0, 1, 2991}


def test_the_shipped_layout_is_valid_on_the_128_grid() -> None:
    validate_layout(LAYOUT)
    assert WORLD_SIZE_ADT == 128


def test_kalimdor_sits_west_and_the_eastern_kingdoms_east_with_a_26_adt_sea_gap() -> None:
    kalimdor = placement_of(1).world_rect()
    eastern_kingdoms = placement_of(0).world_rect()

    assert (kalimdor.min_x, kalimdor.max_x, kalimdor.min_y, kalimdor.max_y) == (4, 52, 32, 87)
    assert (eastern_kingdoms.min_x, eastern_kingdoms.max_x, eastern_kingdoms.min_y, eastern_kingdoms.max_y) == (
        79,
        101,
        38,
        79,
    )
    assert kalimdor.max_x < eastern_kingdoms.min_x
    assert eastern_kingdoms.min_x - kalimdor.max_x - 1 == 26  # Mare Magnum channel in columns 53..78


def test_continental_landmasses_are_centred_on_the_world_grid() -> None:
    kalimdor = placement_of(1)
    eastern_kingdoms = placement_of(0).world_rect()

    # Kalimdor's real landmass (excluding GM Island in the northwest) is adt_x=22..48, adt_y=7..55.
    kalimdor_main_min_x, kalimdor_main_min_y = world_cell(kalimdor, 22, 7)
    kalimdor_main_max_x, kalimdor_main_max_y = world_cell(kalimdor, 48, 55)
    assert (kalimdor_main_min_x, kalimdor_main_max_x) == (26, 52)
    assert (kalimdor_main_min_y, kalimdor_main_max_y) == (39, 87)

    combined_min_x = min(kalimdor_main_min_x, eastern_kingdoms.min_x)
    combined_max_x_edge = max(kalimdor_main_max_x, eastern_kingdoms.max_x) + 1
    combined_min_y = min(kalimdor_main_min_y, eastern_kingdoms.min_y)
    combined_max_y_edge = max(kalimdor_main_max_y, eastern_kingdoms.max_y) + 1

    assert (combined_min_x, combined_max_x_edge) == (26, 102)
    assert (combined_min_x + combined_max_x_edge) / 2 == 64.0
    assert (combined_min_y, combined_max_y_edge) == (38, 88)
    assert (combined_min_y + combined_max_y_edge) / 2 == 63.0


def test_the_recorded_footprints_are_the_client_adt_bounds() -> None:
    assert placement_of(0).footprint == Footprint(min_x=23, max_x=45, min_y=20, max_y=61)
    assert placement_of(1).footprint == Footprint(min_x=0, max_x=48, min_y=0, max_y=55)


def test_a_footprint_must_not_be_empty() -> None:
    with pytest.raises(LayoutError, match="empty footprint"):
        Footprint(min_x=5, max_x=4, min_y=0, max_y=0)


def test_overlapping_placements_are_refused() -> None:
    first = _placement(0, 10, 10, SQUARE)
    second = _placement(1, 19, 15, SQUARE)  # shares column 19 with the first

    with pytest.raises(LayoutError, match="overlap"):
        validate_layout([first, second])


def test_touching_but_not_overlapping_placements_are_accepted() -> None:
    first = _placement(0, 10, 10, SQUARE)
    second = _placement(1, 20, 10, SQUARE)  # starts right after the first one ends

    validate_layout([first, second])


def test_a_placement_outside_the_grid_is_refused_on_either_edge() -> None:
    with pytest.raises(LayoutError, match="does not fit"):
        validate_layout([_placement(0, 120, 0, SQUARE)])  # columns 120..129 on a 128 grid
    with pytest.raises(LayoutError, match="does not fit"):
        validate_layout([_placement(0, -1, 0, SQUARE)])


def test_the_same_map_placed_twice_is_refused() -> None:
    with pytest.raises(LayoutError, match="placed twice"):
        validate_layout([_placement(0, 0, 0, SQUARE), _placement(0, 50, 50, SQUARE)])


def test_an_adt_maps_to_its_world_cell_by_the_offset() -> None:
    placement = _placement(1, world_x=26, world_y=36, footprint=Footprint(0, 48, 0, 55))

    assert world_cell(placement, 0, 0) == (26, 36)
    assert world_cell(placement, 48, 55) == (74, 91)


def test_an_adt_outside_the_recorded_footprint_is_an_error_not_a_clamp() -> None:
    placement = _placement(1, world_x=26, world_y=36, footprint=Footprint(0, 48, 0, 55))

    with pytest.raises(LayoutError, match="outside its recorded footprint"):
        world_cell(placement, 49, 0)


def test_an_unknown_map_has_no_placement() -> None:
    with pytest.raises(LayoutError, match="no entry"):
        placement_of(999)


def test_isla_zephras_sits_in_mare_magnum_without_overlapping_continents() -> None:
    zephras = placement_of(2991)
    rect = zephras.world_rect()

    assert zephras.footprint == Footprint(min_x=25, max_x=33, min_y=22, max_y=29)
    assert (rect.min_x, rect.max_x, rect.min_y, rect.max_y) == (61, 69, 39, 46)
    assert (rect.min_x + rect.max_x + 1) / 2 == 65.5
    assert not rect.overlaps(placement_of(0).world_rect())
    assert not rect.overlaps(placement_of(1).world_rect())


def test_excluded_adts_cover_gm_island_and_gillijim() -> None:
    azeroth = placement_of(0)
    kalimdor = placement_of(1)

    assert (26, 56) in azeroth.excluded_adts
    assert azeroth.excluded_adts == frozenset((x, y) for x in range(25, 28) for y in range(56, 58))
    assert (1, 1) in kalimdor.excluded_adts
    assert kalimdor.excluded_adts == frozenset((x, y) for x in range(0, 3) for y in range(0, 3))


def test_zephras_excludes_42_void_border_adts_and_keeps_core() -> None:
    zephras = placement_of(2991)
    excluded = zephras.excluded_adts
    core = {(x, y) for x in range(27, 32) for y in range(23, 29)}

    assert len(core) == 30
    assert len(excluded) == 42
    assert (25, 22) in excluded
    assert (33, 29) in excluded
    assert (29, 25) not in excluded
    assert (29, 28) not in excluded
    assert excluded.isdisjoint(core)
    assert zephras.min_terrain_z == 200.0
    assert zephras.mccv_void_fade == (0.15, 0.6)
    assert placement_of(0).min_terrain_z is None
    assert placement_of(0).mccv_void_fade is None
    assert placement_of(1).min_terrain_z is None
    assert placement_of(1).mccv_void_fade is None


class _FakeWdtStorage:
    """Minimal CASC storage stub for `_plan_tiles` and `run_liquids` regression tests."""

    def __init__(self, files: dict[int, bytes], minimap_ekeys: dict[int, bytes]) -> None:
        """Initialize with synthetic FDID bytes and minimap EKeys.

        Args:
            files: Mapping of FileDataID to raw file bytes.
            minimap_ekeys: Mapping of minimap FileDataID to synthetic 16-byte EKey."""
        self._files = files
        self._minimap_ekeys = minimap_ekeys

    def __enter__(self) -> _FakeWdtStorage:
        """Enter context manager."""
        return self

    def __exit__(self, *args: object) -> None:
        """Exit context manager."""

    @property
    def build(self) -> str:
        """Return synthetic client build string."""
        return "1.60.1.71139"

    def read_fdid(self, fdid: int) -> bytes:
        """Return bytes for a synthetic FileDataID.

        Args:
            fdid: Requested FileDataID.

        Returns:
            Raw bytes stored for `fdid`."""
        return self._files[fdid]

    def locate_fdids(self, fdids: Iterable[int]) -> dict[int, bytes]:
        """Return synthetic EKeys for any known minimap FileDataIDs.

        Args:
            fdids: Requested minimap FileDataIDs.

        Returns:
            Mapping from FileDataID to EKey."""
        return {fdid: self._minimap_ekeys[fdid] for fdid in fdids if fdid in self._minimap_ekeys}


@pytest.mark.parametrize(
    ("map_id", "map_name", "excluded_xy", "kept_xy"),
    [
        (0, "azeroth", (26, 56), (32, 48)),
        (1, "kalimdor", (1, 1), (30, 30)),
    ],
)
def test_plan_tiles_discards_gm_island_and_gillijim_and_logs_excluded(
    monkeypatch: pytest.MonkeyPatch,
    map_id: int,
    map_name: str,
    excluded_xy: tuple[int, int],
    kept_xy: tuple[int, int],
) -> None:
    wdt_id = 100 + map_id
    excluded_root, excluded_mini = 2001, 3001
    kept_root, kept_mini = 2002, 3002
    wdt_bytes = wdt_chunk(
        "MAID",
        maid_payload(
            {
                maid_index(*excluded_xy): [excluded_root, 0, 0, 0, 0, 0, 0, excluded_mini],
                maid_index(*kept_xy): [kept_root, 0, 0, 0, 0, 0, 0, kept_mini],
            }
        ),
    )
    listfile = Listfile(
        {
            f"world/maps/{map_name}/{map_name}.wdt": wdt_id,
            f"world/maps/{map_name}/{map_name}_{excluded_xy[0]}_{excluded_xy[1]}.adt": excluded_root,
            f"world/maps/{map_name}/{map_name}_{kept_xy[0]}_{kept_xy[1]}.adt": kept_root,
        }
    )
    storage = _FakeWdtStorage(
        files={wdt_id: wdt_bytes},
        minimap_ekeys={excluded_mini: b"\x01" * 16, kept_mini: b"\x02" * 16},
    )
    events: list[tuple[int, str, dict[str, object]]] = []
    monkeypatch.setattr(telemetry, "log", lambda level, event, **fields: events.append((level, event, fields)))

    stats = TerrainStats()
    plans, resolved = _plan_tiles(storage, listfile, map_name, placement_of(map_id), stats)  # type: ignore[arg-type]

    assert [(plan.x, plan.y) for plan in plans] == [kept_xy]
    assert set(resolved) == {kept_mini}
    assert stats.adt_entries == 2
    assert stats.excluded == 1
    assert any(event == "adt.excluded" and fields == {"map_id": map_id, "count": 1} for _, event, fields in events)


def test_plan_tiles_resolves_maid_coordinates_when_map_is_absent_from_listfile() -> None:
    zephras_wdt = wdt_fdid(2991)
    assert zephras_wdt == 7198644

    wdt_bytes = wdt_chunk(
        "MAID",
        maid_payload(
            {
                maid_index(27, 23): [4001, 0, 0, 5001, 0, 0, 0, 6001],
                maid_index(31, 27): [4002, 0, 0, 5002, 0, 0, 0, 6002],
            }
        ),
    )
    storage = _FakeWdtStorage(
        files={zephras_wdt: wdt_bytes},
        minimap_ekeys={6001: b"\x11" * 16, 6002: b"\x12" * 16},
    )
    stats = TerrainStats()

    plans, resolved = _plan_tiles(storage, Listfile({}), "2991", placement_of(2991), stats)  # type: ignore[arg-type]

    assert [(plan.x, plan.y) for plan in plans] == [(27, 23), (31, 27)]
    assert set(resolved) == {6001, 6002}
    assert stats.skipped == 0
    assert stats.excluded == 0


def test_run_liquids_discards_excluded_adts_and_logs_count(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    wdt_id = 101
    gm_root, kept_root = 7001, 7002
    empty_root_adt = wdt_chunk("MVER", (18).to_bytes(4, "little"))
    wdt_bytes = wdt_chunk(
        "MAID",
        maid_payload(
            {
                maid_index(1, 1): [gm_root, 0, 0, 0, 0, 0, 0, 0],
                maid_index(30, 30): [kept_root, 0, 0, 0, 0, 0, 0, 0],
            }
        ),
    )
    listfile_path = tmp_path / "cache" / "listfile" / "community-listfile.csv"
    listfile_path.parent.mkdir(parents=True, exist_ok=True)
    listfile_path.write_text(
        f"{wdt_id};world/maps/kalimdor/kalimdor.wdt\n"
        f"{gm_root};world/maps/kalimdor/kalimdor_1_1.adt\n"
        f"{kept_root};world/maps/kalimdor/kalimdor_30_30.adt\n",
        encoding="utf-8",
    )

    storage = _FakeWdtStorage(
        files={wdt_id: wdt_bytes, gm_root: empty_root_adt, kept_root: empty_root_adt},
        minimap_ekeys={},
    )
    events: list[tuple[int, str, dict[str, object]]] = []
    monkeypatch.setattr("wowmap_import.terrain.CascStorage", lambda root, product: storage)
    monkeypatch.setattr("wowmap_import.terrain.ensure_downloaded", lambda path, **kw: path)
    monkeypatch.setattr(telemetry, "log", lambda level, event, **fields: events.append((level, event, fields)))

    settings = Settings(
        wow_root=tmp_path / "wow",
        wow_product="wowf",
        tiles_dir=tmp_path / "tiles",
        cache_dir=tmp_path / "cache",
        database_url=None,
    )
    out = run_liquids(settings, 1, write_db=False)

    assert out.is_file()
    assert any(event == "adt.excluded" and fields == {"map_id": 1, "count": 1} for _, event, fields in events)
    assert any(event == "liquids.summary" and fields.get("adts_total") == 1 for _, event, fields in events)
