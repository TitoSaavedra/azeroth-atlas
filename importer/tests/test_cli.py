"""Command line: `terrain` takes exactly one of `--map-id` and `--all`."""

from __future__ import annotations

import pytest

from wowmap_import.cli import build_parser


def test_all_selects_every_map_without_a_map_id() -> None:
    args = build_parser().parse_args(["terrain", "--all"])

    assert args.all is True
    assert args.map_id is None


def test_a_single_map_is_selected_by_its_id() -> None:
    args = build_parser().parse_args(["terrain", "--map-id", "1", "--no-db"])

    assert args.map_id == 1
    assert args.all is False
    assert args.no_db is True


def test_one_of_the_two_scopes_is_required() -> None:
    with pytest.raises(SystemExit):
        build_parser().parse_args(["terrain"])


def test_the_two_scopes_cannot_be_combined() -> None:
    with pytest.raises(SystemExit):
        build_parser().parse_args(["terrain", "--all", "--map-id", "0"])
