"""Unit tests for foliage instance extraction and the foliage index contract."""

from __future__ import annotations

import json

import pytest

from wowread.m2 import MddfEntry
from wowread.wmo import ADT_SIZE_YARDS

from wowmap_import.foliage import FoliageTile, TileDrawGroup, TileSpecies, TreeInstance, parse_wti_tile
from wowmap_import.foliage_import import (
    SPECIES_CACHE_VERSION,
    _load_species_cache,
    _save_species_cache,
    FoliageSpecies,
    _world_cell,
    assign_species_pages,
    build_instance_tiles,
    is_foliage_path,
    write_foliage_tiles,
)
from wowmap_import.world import placement_of


def _species(fdid: int, index: int = 0, page: int = 0, layer_base: int = 0, views: int = 8) -> FoliageSpecies:
    """Build a small synthetic species record."""
    return FoliageSpecies(
        fdid=fdid,
        path=f"world/test/{fdid}.m2",
        index=index,
        hash=fdid * 17,
        page=page,
        layer_base=layer_base,
        views_per_side=views,
        tile_size_log2=7,
        triangles=100,
        extent=8.0,
        texture_fdids=(fdid + 1,),
    )


def _entry(fdid: int, unique_id: int = 1, position=(0.0, 0.0, 0.0), yaw: float = 90.0) -> MddfEntry:
    """Build an `MDDF` placement for the tests."""
    return MddfEntry(
        file_data_id=fdid,
        name_path=None,
        unique_id=unique_id,
        position=position,
        rotation_deg=(0.0, yaw, 0.0),
        scale=1.0,
        flags=0,
    )


def test_assign_species_pages_wraps_at_page_capacity() -> None:
    """Species are packed into pages without exceeding the layer budget."""
    assigned = assign_species_pages([_species(fdid) for fdid in range(1, 6)], max_layers=128)
    assert [item.index for item in assigned] == [0, 1, 2, 3, 4]
    assert [item.page for item in assigned] == [0, 0, 1, 1, 2]
    assert [item.layer_base for item in assigned] == [0, 64, 0, 64, 0]


def test_assign_species_pages_rejects_too_many_views() -> None:
    """A species cannot request more layers than a page holds."""
    with pytest.raises(ValueError, match="needs 256 layers"):
        assign_species_pages([_species(1, views=16)], max_layers=128)


def test_world_cell_is_rtc_relative_to_the_tile_centre() -> None:
    """A placement at the map origin lands in the placement's world cell with a finite RTC offset."""
    placement = placement_of(0)
    wx, wy, centre, instance = _world_cell(placement, _entry(189927, yaw=90.0))
    assert wx == placement.world_x
    assert wy == placement.world_y
    assert centre == ((wx + 0.5) * ADT_SIZE_YARDS, (wy + 0.5) * ADT_SIZE_YARDS, 0.0)
    assert instance.rtc_x == pytest.approx(-0.5 * ADT_SIZE_YARDS)
    assert instance.rtc_y == pytest.approx(-0.5 * ADT_SIZE_YARDS)
    assert instance.rtc_z == pytest.approx(0.0)
    assert instance.yaw == 16384
    assert instance.flags == 1


def test_world_cell_subtracts_min_terrain_z_and_rebases_below_sea() -> None:
    """`min_terrain_z` is subtracted from `rtc_z`, and submerged elevations rebase to 0.0."""
    placement = placement_of(2991)
    assert placement.min_terrain_z == pytest.approx(200.0)

    _, _, _, above = _world_cell(placement, _entry(189927, position=(0.0, 235.5, 0.0)))
    assert above.rtc_z == pytest.approx(35.5)

    _, _, _, below = _world_cell(placement, _entry(189927, position=(0.0, 180.0, 0.0)))
    assert below.rtc_z == pytest.approx(0.0)


def test_build_instance_tiles_groups_by_page() -> None:
    """Instances are sorted by page and split into contiguous draw groups."""
    placement = placement_of(0)
    first = _species(100, index=0, page=0)
    second = _species(200, index=1, page=1, layer_base=0)
    entries = [(0, placement, object(), {1: _entry(100, unique_id=1), 2: _entry(200, unique_id=2)})]
    tiles = build_instance_tiles(entries, {first.fdid: first, second.fdid: second})
    assert len(tiles) == 1
    tile = next(iter(tiles.values()))
    assert [item.global_species for item in tile.species] == [0, 1]
    assert [(group.page, group.first_instance, group.instance_count) for group in tile.groups] == [
        (0, 0, 1),
        (1, 1, 1),
    ]
    assert [instance.species for instance in tile.instances] == [0, 1]


def test_is_foliage_path_rejects_alpha_props() -> None:
    """Vegetation keywords win, but lamp/banner/crate paths are excluded even with alpha textures."""
    assert is_foliage_path("world/azeroth/elwynn/passivedoodads/trees/elwynntreecanopy01.m2")
    assert is_foliage_path("world/azeroth/duskwood/passivedoodads/bush/duskwoodbush01.m2")
    assert is_foliage_path("world/kalimdor/ashenvale/passivedoodads/plants/fern01.m2")
    assert not is_foliage_path("world/generic/human/passive doodads/flowers/flower01.m2")
    assert not is_foliage_path("world/azeroth/elwynn/passivedoodads/grass/elwynngrass01.m2")
    assert not is_foliage_path("world/azeroth/duskwood/passivedoodads/trees/duskwoodfallenlog01.m2")
    assert not is_foliage_path("world/generic/human/passive doodads/lamps/westernplaguelandslampost01.m2")
    assert not is_foliage_path("world/azeroth/elwynn/passivedoodads/banners/banner01.m2")
    assert not is_foliage_path("world/azeroth/elwynn/passivedoodads/crates/crate01.m2")
    assert not is_foliage_path("")


def test_write_foliage_tiles_round_trips_index_and_wti(tmp_path) -> None:
    """The index references a decodable .wti tile and the species metadata is serialized."""
    species = [_species(189927, index=0, page=0, layer_base=0)]
    tile = FoliageTile(
        tile_wx=10,
        tile_wy=20,
        center=(1.0, 2.0, 3.0),
        species=(
            TileSpecies(
                species_hash=species[0].hash,
                global_species=0,
                page=0,
                layer_base=0,
                views_per_side=8,
                tile_size_log2=7,
            ),
        ),
        instances=(TreeInstance(0.0, 0.0, 0.0, 0, 0, 1.0, 7, flags=1),),
        groups=(TileDrawGroup(page=0, first_instance=0, instance_count=1),),
    )
    index, total = write_foliage_tiles(
        tmp_path,
        {(10, 20): tile},
        species,
        views_per_side=8,
        tile_size=128,
        max_layers=2048,
    )
    assert total > 0
    payload = json.loads((tmp_path / "foliage" / "index.json").read_text(encoding="utf-8"))
    assert payload["partial"] is False
    assert payload["species"][0]["fdid"] == 189927
    assert payload["tiles"][0]["file"] == "10_20.wti"
    assert index["pages"][0]["layers"] == 2048
    decoded = parse_wti_tile((tmp_path / "foliage" / "10_20.wti").read_bytes())
    assert decoded == tile


def test_species_cache_round_trips_and_rejects_other_builds(tmp_path) -> None:
    """The census cache round-trips metadata and ignores a different client build or version."""
    path = tmp_path / "species.json"
    entries = {
        1: {"path": "world/t.m2", "triangles": 10, "extent": 5.0, "textures": [2, 3]},
        4: None,
    }
    _save_species_cache(path, "1.60.1.71309", entries)
    assert _load_species_cache(path, "1.60.1.71309") == entries
    assert _load_species_cache(path, "1.60.1.99999") == {}


def test_species_cache_version_is_part_of_the_payload(tmp_path) -> None:
    """A cache written by another version is ignored."""
    import json

    path = tmp_path / "species.json"
    path.write_text(
        json.dumps({"version": SPECIES_CACHE_VERSION + 1, "build": "b", "species": {}}),
        encoding="utf-8",
    )
    assert _load_species_cache(path, "b") == {}
