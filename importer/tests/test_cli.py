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


def test_liquids_subcommand_accepts_all_map_id_and_map_alias() -> None:
    args_all = build_parser().parse_args(["liquids", "--all", "--no-db"])
    assert args_all.command == "liquids"
    assert args_all.all is True
    assert args_all.map_id is None
    assert args_all.no_db is True

    args_map = build_parser().parse_args(["liquids", "--map", "0"])
    assert args_map.command == "liquids"
    assert args_map.map_id == 0
    assert args_map.all is False
    assert args_map.no_db is False

    args_map_id = build_parser().parse_args(["liquids", "--map-id", "1"])
    assert args_map_id.command == "liquids"
    assert args_map_id.map_id == 1


def test_liquids_requires_scope_and_rejects_both_scopes() -> None:
    with pytest.raises(SystemExit):
        build_parser().parse_args(["liquids"])
    with pytest.raises(SystemExit):
        build_parser().parse_args(["liquids", "--all", "--map", "0"])


def test_foliage_subcommand_accepts_map_scope_and_limits() -> None:
    args = build_parser().parse_args(
        ["foliage", "--map-id", "0", "--no-db", "--limit", "3", "--views", "8"]
    )
    assert args.command == "foliage"
    assert args.map_id == 0
    assert args.no_db is True
    assert args.limit == 3
    assert args.views == 8
    assert args.tile_size == 128
    assert args.max_layers == 2048
