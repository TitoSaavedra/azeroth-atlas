"""Build config parsing: `key = value` lines, hex keys for `root` and `encoding`, and the config file location."""

from pathlib import Path

import pytest
from builders import build_config

from wowread.config import config_file_path, parse_build_config
from wowread.errors import FormatError

ROOT_CKEY = "0123456789abcdef0123456789abcdef"
ENCODING_CKEY = "fedcba9876543210fedcba9876543210"
ENCODING_EKEY = "00112233445566778899aabbccddeeff"


def test_root_and_encoding_keys_are_decoded_from_hex() -> None:
    config = parse_build_config(
        build_config({"root": ROOT_CKEY, "encoding": f"{ENCODING_CKEY} {ENCODING_EKEY}"}),
    )

    assert config.first_hex("root") == bytes.fromhex(ROOT_CKEY)
    assert config.get_hex("encoding") == (bytes.fromhex(ENCODING_CKEY), bytes.fromhex(ENCODING_EKEY))


def test_the_encoding_entry_keeps_the_encoding_key_as_its_second_token() -> None:
    config = parse_build_config(build_config({"encoding": f"{ENCODING_CKEY} {ENCODING_EKEY}"}))

    assert config.get_hex("encoding")[1] == bytes.fromhex(ENCODING_EKEY)


def test_comments_blank_lines_and_spacing_are_ignored() -> None:
    text = f"# build config\n\n   root   =   {ROOT_CKEY}  \n"

    assert parse_build_config(text).first_hex("root") == bytes.fromhex(ROOT_CKEY)


def test_a_missing_key_is_a_format_error() -> None:
    config = parse_build_config(build_config({"root": ROOT_CKEY}))

    with pytest.raises(FormatError, match="no 'encoding' entry"):
        config.get_hex("encoding")


def test_a_value_that_is_not_hex_is_a_format_error() -> None:
    config = parse_build_config(build_config({"root": "not-hex-at-all"}))

    with pytest.raises(FormatError, match="is not hex"):
        config.get_hex("root")


def test_a_line_without_an_equals_sign_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="without '='"):
        parse_build_config("root 0123\n")


def test_a_file_with_no_entries_is_a_format_error() -> None:
    with pytest.raises(FormatError, match="no entries"):
        parse_build_config("# only a comment\n")


def test_config_blobs_live_under_the_first_four_key_characters(tmp_path: Path) -> None:
    path = config_file_path(tmp_path, "abcdef0123")

    assert path == tmp_path / "config" / "ab" / "cd" / "abcdef0123"


def test_a_key_shorter_than_four_characters_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(FormatError, match="too short"):
        config_file_path(tmp_path, "abc")
