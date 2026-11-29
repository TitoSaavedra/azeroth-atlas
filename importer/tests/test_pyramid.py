"""Tile pyramid math: the zoom levels, parents and children, and the planning of which tiles get written.

The planning tests run `build_pyramid` with an in-process executor and a fake `compose_parent`, so no image is
encoded. One real merge test checks the 2 x 2 composition with four solid-colour tiles.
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
    tile_file,
    tiles_per_side,
)

MAP_ID = 0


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
    """(zoom, x, y) of a tile path written by `tile_file`."""
    parts = Path(path).parts
    return int(parts[-3]), int(parts[-2]), int(parts[-1].removesuffix(".webp"))


def test_zoom_levels_match_the_adt_grid() -> None:
    assert (MIN_ZOOM, MAX_ZOOM, TILE_SIZE) == (0, 6, 512)
    assert tiles_per_side(MAX_ZOOM) == 64  # one tile per ADT
    assert tiles_per_side(MIN_ZOOM) == 1  # the whole continent in one tile


def test_a_tile_is_the_parent_of_four_children_and_each_child_has_one_parent() -> None:
    assert parent_of(63, 1) == (31, 0)
    assert children_of(2, 3) == ((0, 0, 4, 6), (1, 0, 5, 6), (0, 1, 4, 7), (1, 1, 5, 7))
    for dx, dy, child_x, child_y in children_of(2, 3):
        assert parent_of(child_x, child_y) == (2, 3)


def test_zoom_6_chains_down_to_zoom_0_in_halves() -> None:
    x, y = 63, 63
    chain = []
    for _ in range(MAX_ZOOM - MIN_ZOOM):
        x, y = parent_of(x, y)
        chain.append((x, y))

    assert chain[-1] == (0, 0)
    assert len(chain) == MAX_ZOOM


def test_tile_files_follow_the_terrain_layout(tmp_path: Path) -> None:
    path = tile_file(tmp_path, 0, 6, 12, 34)

    assert path.relative_to(tmp_path).parts == ("terrain", "0", "6", "12", "34.webp")


def test_only_parents_of_existing_tiles_are_built_and_only_with_their_existing_children(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    composed: dict[tuple[int, int, int], set[tuple[int, int]]] = {}

    def fake_compose(children: list[tuple[int, int, str]], destination: str) -> None:
        zoom, x, y = _coords(destination)
        composed[(zoom, x, y)] = {(dx, dy) for dx, dy, _ in children}
        for _, _, child_path in children:
            assert _coords(child_path)[0] == zoom + 1

    monkeypatch.setattr(pyramid, "compose_parent", fake_compose)
    base = {(0, 0), (1, 0), (10, 11)}

    result = build_pyramid(InlineExecutor(), tiles_dir=tmp_path, map_id=MAP_ID, base_tiles=base, window=4)

    assert result.failures == []
    assert result.written_per_zoom == {5: 2, 4: 2, 3: 2, 2: 1, 1: 1, 0: 1}
    # Zoom 5: (0, 0) gets quadrants (0, 0) and (1, 0); (5, 5) gets only (0, 1), the other quadrants have no data.
    assert composed[(5, 0, 0)] == {(0, 0), (1, 0)}
    assert composed[(5, 5, 5)] == {(0, 1)}
    assert set(composed) == {
        (5, 0, 0),
        (5, 5, 5),
        (4, 0, 0),
        (4, 2, 2),
        (3, 0, 0),
        (3, 1, 1),
        (2, 0, 0),
        (1, 0, 0),
        (0, 0, 0),
    }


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

    result = build_pyramid(InlineExecutor(), tiles_dir=tmp_path, map_id=MAP_ID, base_tiles=[(0, 0)], window=2)

    ((zoom, x, y, error),) = result.failures
    assert (zoom, x, y) == (5, 0, 0)
    assert isinstance(error, RuntimeError)
    assert all(calls_zoom == 5 for calls_zoom, _, _ in calls)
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
