"""`.build.info` parsing: typed header, one row per product, and picking the `wowf` row."""

import pytest
from builders import build_info

from wowread.buildinfo import parse_build_info, select_product
from wowread.errors import FormatError

COLUMNS = [
    "Branch!STRING:0",
    "Active!DEC:1",
    "Build Key!HEX:16",
    "Version!STRING:0",
    "Product!STRING:0",
]


def test_header_names_are_the_column_keys_without_their_types() -> None:
    text = build_info(COLUMNS, [["us", "1", "a1b2c3", "1.60.1.71139", "wowf"]])

    (row,) = parse_build_info(text)

    assert row.fields == {
        "Branch": "us",
        "Active": "1",
        "Build Key": "a1b2c3",
        "Version": "1.60.1.71139",
        "Product": "wowf",
    }
    assert row.build_key == "a1b2c3"
    assert row.version == "1.60.1.71139"
    assert row.product == "wowf"


def test_select_product_picks_the_wowf_row_among_several_products() -> None:
    text = build_info(
        COLUMNS,
        [
            ["us", "0", "1111", "1.60.1.71000", "wow"],
            ["us", "1", "2222", "1.60.1.71139", "wowf"],
            ["us", "0", "3333", "5.5.5.55555", "wow_classic"],
        ],
    )

    row = select_product(parse_build_info(text), "wowf")

    assert row.build_key == "2222"
    assert row.version == "1.60.1.71139"


def test_select_product_reports_the_products_that_exist() -> None:
    text = build_info(COLUMNS, [["us", "1", "1111", "1.0.0.1", "wow"]])

    with pytest.raises(FormatError, match=r"'wowf'.*available.*'wow'"):
        select_product(parse_build_info(text), "wowf")


def test_blank_lines_are_ignored() -> None:
    text = f"\n{'|'.join(COLUMNS)}\n\n{'|'.join(['us', '1', 'ab', '1.0.0.1', 'wowf'])}\n\n"

    rows = parse_build_info(text)

    assert [row.product for row in rows] == ["wowf"]


def test_a_row_with_the_wrong_number_of_columns_is_rejected() -> None:
    text = build_info(COLUMNS, [["us", "1", "ab", "wowf"]])

    with pytest.raises(FormatError, match="line 2 has 4 columns, expected 5"):
        parse_build_info(text)


def test_duplicate_column_names_are_rejected() -> None:
    text = build_info(["Product!STRING:0", "Product!STRING:0"], [["wowf", "wowf"]])

    with pytest.raises(FormatError, match="duplicate"):
        parse_build_info(text)


def test_an_empty_file_is_rejected() -> None:
    with pytest.raises(FormatError, match="empty"):
        parse_build_info("\n  \n")
