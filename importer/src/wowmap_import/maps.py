"""Known maps: the internal name of each map id the importer can import, and where it sits on the world (world.py)."""

from __future__ import annotations

KNOWN_MAPS: dict[int, str] = {
    0: "azeroth",  # Eastern Kingdoms
    1: "kalimdor",  # Kalimdor
    2991: "2991",  # Isla Zephras (WoW Forever)
}

KNOWN_WDT_FDIDS: dict[int, int] = {
    2991: 7198644,  # world/maps/2991/2991.wdt (WoW Forever build 1.60.1.71139)
}


class UnknownMapError(Exception):
    """Raised when a map id has no internal name in `KNOWN_MAPS`."""


def internal_name(map_id: int) -> str:
    """Return the internal name of a known map.

    Args:
        map_id: Map id, for example 0 or 1.

    Returns:
        The internal name, for example `azeroth`.

    Raises:
        UnknownMapError: If `map_id` is not in `KNOWN_MAPS`."""
    try:
        return KNOWN_MAPS[map_id]
    except KeyError as exc:
        raise UnknownMapError(f"map id {map_id} is not known (known: {sorted(KNOWN_MAPS)})") from exc


def wdt_fdid(map_id: int) -> int | None:
    """Return the known WDT FileDataID for a map when it may be absent from the community listfile.

    Args:
        map_id: Map id to look up.

    Returns:
        The WDT FileDataID recorded in `KNOWN_WDT_FDIDS`, or None when the map relies on the listfile."""
    return KNOWN_WDT_FDIDS.get(map_id)
