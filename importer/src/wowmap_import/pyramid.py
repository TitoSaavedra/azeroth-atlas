"""World pyramid: each zoom level merges 2 x 2 tiles of the level below. Only tiles with data are written.

A run rewrites the zoom-7 tiles of the cells it imported, then rebuilds only their ancestors. Every parent is composed
from the children found on disk, so a continent that was not imported in this run keeps its tiles and is merged in
as it is. Importing one map never drops another.
"""

from __future__ import annotations

from collections.abc import Iterable
from concurrent.futures import Executor
from dataclasses import dataclass, field
from pathlib import Path

from .pool import run_bounded
from .tiles import MAX_ZOOM, MIN_ZOOM, children_of, compose_parent, parents_of, tile_file


@dataclass
class PyramidResult:
    written_per_zoom: dict[int, int] = field(default_factory=dict)
    failures: list[tuple[int, int, int, BaseException]] = field(default_factory=list)


def build_pyramid(
    executor: Executor,
    *,
    tiles_dir: Path,
    touched: Iterable[tuple[int, int]],
    window: int,
) -> PyramidResult:
    """Rebuild the ancestors of the zoom-MAX_ZOOM world cells `touched`, from MAX_ZOOM-1 down to MIN_ZOOM.

    Children are read from disk, so tiles written by an earlier run (another map) are merged in too. A parent whose
    compose fails is not used as a child of the next level, so its ancestors are not built from partial data. Failures
    are returned, not raised, so the caller can report every one of them.
    """
    result = PyramidResult()
    current = set(touched)
    for zoom in range(MAX_ZOOM - 1, MIN_ZOOM - 1, -1):
        child_zoom = zoom + 1
        parents = parents_of(current)

        def jobs(parents=parents, child_zoom=child_zoom, zoom=zoom):
            for parent_x, parent_y in parents:
                children = [
                    (dx, dy, str(path))
                    for dx, dy, child_x, child_y in children_of(parent_x, parent_y)
                    if (path := tile_file(tiles_dir, child_zoom, child_x, child_y)).is_file()
                ]
                if not children:  # cannot happen for a touched cell; never write an empty tile
                    continue
                destination = str(tile_file(tiles_dir, zoom, parent_x, parent_y))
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
