"""World pyramid math: the zoom levels, parents and children, and the rebuild of only the ancestors of the cells a run
touched. Children are read from disk, so a continent that is not part of the run is merged in as it is.

The planning tests run `build_pyramid` with an in-process executor and a fake `compose_parent`, so no image is
encoded. The real merge tests check the 2 x 2 composition with solid-colour tiles.
"""

from __future__ import annotations

from collections.abc import Callable
from concurrent.futures import Executor, Future
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from wowmap_import import pyramid
from wowmap_import.pyramid import build_pyramid
from wowmap_import.tiles import (
    MAX_ZOOM,
    MIN_ZOOM,
    TILE_SIZE,
    children_of,
    compose_parent,
    parent_of,
    parents_of,
    tile_file,
    tiles_per_side,
)


class InlineExecutor(Executor):
    """Runs every job immediately in this process, so the planning can be checked without a process pool."""

    def submit(self, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Future[Any]:
        future: Future[Any] = Future()
        try:
            future.set_result(fn(*args, **kwargs))
        except BaseException as exc:  # the caller inspects the future, as with a real pool
            future.set_exception(exc)
        return future


def _coords(path: str) -> tuple[int, int, int]:
    """Read the (zoom, x, y) of a tile path written by `tile_file`.

    Args:
        path: Path of a tile.

    Returns:
        The zoom level, column and row encoded in the path."""
    parts = Path(path).parts
    return int(parts[-3]), int(parts[-2]), int(parts[-1].removesuffix(".webp"))


def _put_path(path: str) -> None:
    """Create a stand-in file where a tile would be written.

    Args:
        path: Path of the file to create; its parent folders are created too."""
    file = Path(path)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(b"tile")


def _put_tile(tiles_dir: Path, zoom: int, x: int, y: int) -> None:
    """Create the stand-in file of one world tile on disk.

    Args:
        tiles_dir: Root of the tile volume.
        zoom: Zoom level of the tile.
        x: Tile column.
        y: Tile row."""
    _put_path(str(tile_file(tiles_dir, zoom, x, y)))


def test_zoom_levels_match_the_world_grid() -> None:
    assert (MIN_ZOOM, MAX_ZOOM, TILE_SIZE) == (0, 8, 512)
    assert tiles_per_side(MAX_ZOOM) == 256  # 2 x 2 tiles per ADT of the 128 x 128 world grid
    assert tiles_per_side(MIN_ZOOM) == 1  # the whole world in one tile


def test_a_tile_is_the_parent_of_four_children_and_each_child_has_one_parent() -> None:
    assert parent_of(255, 1) == (127, 0)
    assert children_of(2, 3) == ((0, 0, 4, 6), (1, 0, 5, 6), (0, 1, 4, 7), (1, 1, 5, 7))
    for dx, dy, child_x, child_y in children_of(2, 3):
        assert parent_of(child_x, child_y) == (2, 3)


def test_zoom_8_chains_down_to_zoom_0_in_halves() -> None:
    x, y = 255, 255
    chain = []
    for _ in range(MAX_ZOOM - MIN_ZOOM):
        x, y = parent_of(x, y)
        chain.append((x, y))

    assert chain[-1] == (0, 0)
    assert len(chain) == MAX_ZOOM


def test_parents_are_distinct_and_sorted() -> None:
    assert parents_of([(1, 0), (10, 11), (0, 0), (0, 1)]) == [(0, 0), (5, 5)]
    assert parents_of([]) == []


def test_tile_files_follow_the_world_layout(tmp_path: Path) -> None:
    path = tile_file(tmp_path, 7, 12, 34)

    assert path.relative_to(tmp_path).parts == ("world", "7", "12", "34.webp")


def test_only_the_ancestors_of_the_touched_cells_are_rebuilt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    composed: dict[tuple[int, int, int], set[tuple[int, int]]] = {}

    def fake_compose(children: list[tuple[int, int, str]], destination: str) -> None:
        zoom, x, y = _coords(destination)
        composed[(zoom, x, y)] = {(dx, dy) for dx, dy, _ in children}
        for _, _, child_path in children:
            assert _coords(child_path)[0] == zoom + 1
        _put_path(destination)

    monkeypatch.setattr(pyramid, "compose_parent", fake_compose)
    touched = [(0, 0), (1, 0), (100, 101)]
    for x, y in touched:
        _put_tile(tmp_path, MAX_ZOOM, x, y)

    result = build_pyramid(InlineExecutor(), tiles_dir=tmp_path, touched=touched, window=4)

    assert result.failures == []
    assert result.written_per_zoom == {7: 2, 6: 2, 5: 2, 4: 2, 3: 2, 2: 2, 1: 1, 0: 1}
    # Zoom 7: (0, 0) gets quadrants (0, 0) and (1, 0); (50, 50) gets only (0, 1), the other quadrants have no data.
    assert composed[(7, 0, 0)] == {(0, 0), (1, 0)}
    assert composed[(7, 50, 50)] == {(0, 1)}
    assert set(composed) == {
        (7, 0, 0),
        (7, 50, 50),
        (6, 0, 0),
        (6, 25, 25),
        (5, 0, 0),
        (5, 12, 12),
        (4, 0, 0),
        (4, 6, 6),
        (3, 0, 0),
        (3, 3, 3),
        (2, 0, 0),
        (2, 1, 1),
        (1, 0, 0),
        (0, 0, 0),
    }


def test_a_continent_not_in_this_run_is_merged_from_the_tiles_on_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    composed: dict[tuple[int, int, int], set[tuple[int, int]]] = {}

    def fake_compose(children: list[tuple[int, int, str]], destination: str) -> None:
        composed[_coords(destination)] = {(dx, dy) for dx, dy, _ in children}
        _put_path(destination)

    monkeypatch.setattr(pyramid, "compose_parent", fake_compose)
    _put_tile(tmp_path, MAX_ZOOM, 0, 0)  # imported in this run
    _put_tile(tmp_path, MAX_ZOOM, 1, 0)  # the other continent, from an earlier run, not touched now

    result = build_pyramid(InlineExecutor(), tiles_dir=tmp_path, touched=[(0, 0)], window=2)

    assert result.failures == []
    assert composed[(7, 0, 0)] == {(0, 0), (1, 0)}


def test_a_failed_parent_is_reported_and_its_ancestors_are_not_built(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[int, int, int]] = []

    def failing_compose(children: list[tuple[int, int, str]], destination: str) -> None:
        coords = _coords(destination)
        calls.append(coords)
        if coords[0] == MAX_ZOOM - 1:
            raise RuntimeError("encoder crashed")

    monkeypatch.setattr(pyramid, "compose_parent", failing_compose)
    _put_tile(tmp_path, MAX_ZOOM, 0, 0)

    result = build_pyramid(InlineExecutor(), tiles_dir=tmp_path, touched=[(0, 0)], window=2)

    ((zoom, x, y, error),) = result.failures
    assert (zoom, x, y) == (7, 0, 0)
    assert isinstance(error, RuntimeError)
    assert all(calls_zoom == 7 for calls_zoom, _, _ in calls)
    assert result.written_per_zoom == {level: 0 for level in range(MIN_ZOOM, MAX_ZOOM)}


def test_compose_parent_places_each_child_in_its_quadrant(tmp_path: Path) -> None:
    colours = {(0, 0): (200, 0, 0), (1, 0): (0, 200, 0), (0, 1): (0, 0, 200), (1, 1): (200, 200, 0)}
    children = []
    for (quadrant_x, quadrant_y), colour in colours.items():
        child = tmp_path / f"child-{quadrant_x}{quadrant_y}.png"
        Image.new("RGBA", (TILE_SIZE, TILE_SIZE), (*colour, 255)).save(child)
        children.append((quadrant_x, quadrant_y, str(child)))
    destination = tmp_path / "parent.webp"

    compose_parent(children, str(destination))

    image = _open_rgba(destination)
    assert image.size == (TILE_SIZE, TILE_SIZE)
    for (quadrant_x, quadrant_y), colour in colours.items():
        _assert_close(image.getpixel(_quadrant_centre(quadrant_x, quadrant_y)), colour)


def test_a_missing_quadrant_stays_transparent(tmp_path: Path) -> None:
    child = tmp_path / "only.png"
    Image.new("RGBA", (TILE_SIZE, TILE_SIZE), (10, 120, 30, 255)).save(child)
    destination = tmp_path / "parent.webp"

    compose_parent([(1, 1, str(child))], str(destination))

    image = _open_rgba(destination)
    assert image.getpixel(_quadrant_centre(0, 0))[3] <= 8
    _assert_close(image.getpixel(_quadrant_centre(1, 1)), (10, 120, 30))


def _quadrant_centre(quadrant_x: int, quadrant_y: int) -> tuple[int, int]:
    half = TILE_SIZE // 2
    return quadrant_x * half + half // 2, quadrant_y * half + half // 2


def _open_rgba(path: Path) -> Image.Image:
    with Image.open(path) as image:
        assert image.format == "WEBP"
        return image.convert("RGBA")


def _assert_close(actual: tuple[int, ...], expected: tuple[int, int, int], tolerance: int = 6) -> None:
    """WebP is lossy, so solid colours are compared within a small tolerance (the alpha channel is not checked)."""
    for got, want in zip(actual[:3], expected, strict=True):
        assert abs(got - want) <= tolerance, f"{actual} is not close to {expected}"
