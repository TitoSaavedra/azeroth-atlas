"""Zoom-out pyramid: each level merges 2 x 2 tiles of the level below. Only tiles with data are written."""

from __future__ import annotations

from collections.abc import Iterable
from concurrent.futures import Executor
from dataclasses import dataclass, field
from pathlib import Path

from .pool import run_bounded
from .tiles import MAX_ZOOM, MIN_ZOOM, children_of, compose_parent, parent_of, tile_file


@dataclass
class PyramidResult:
    written_per_zoom: dict[int, int] = field(default_factory=dict)
    failures: list[tuple[int, int, int, BaseException]] = field(default_factory=list)


def build_pyramid(
    executor: Executor,
    *,
    tiles_dir: Path,
    map_id: int,
    base_tiles: Iterable[tuple[int, int]],
    window: int,
) -> PyramidResult:
    """Build zooms MAX_ZOOM-1 down to MIN_ZOOM from the zoom MAX_ZOOM tiles `base_tiles` (x, y pairs).

    Parents are only created where at least one child exists. Failures are returned, not raised, so the caller
    can report every one of them.
    """
    result = PyramidResult()
    current = set(base_tiles)
    for zoom in range(MAX_ZOOM - 1, MIN_ZOOM - 1, -1):
        child_zoom = zoom + 1
        parents = sorted({parent_of(x, y) for x, y in current})

        def jobs(parents=parents, child_zoom=child_zoom, current=current, zoom=zoom):
            for parent_x, parent_y in parents:
                children = [
                    (dx, dy, str(tile_file(tiles_dir, map_id, child_zoom, child_x, child_y)))
                    for dx, dy, child_x, child_y in children_of(parent_x, parent_y)
                    if (child_x, child_y) in current
                ]
                destination = str(tile_file(tiles_dir, map_id, zoom, parent_x, parent_y))
                yield (parent_x, parent_y), (children, destination)

        written: set[tuple[int, int]] = set()
        for (parent_x, parent_y), future in run_bounded(executor, compose_parent, jobs(), window=window):
            error = future.exception()
            if error is None:
                written.add((parent_x, parent_y))
            else:
                result.failures.append((zoom, parent_x, parent_y, error))
        result.written_per_zoom[zoom] = len(written)
        current = written
    return result
