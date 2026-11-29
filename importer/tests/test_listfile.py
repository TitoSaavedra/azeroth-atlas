"""Community listfile: parsing, case-insensitive lookups, path filters, and the cached download."""

import io
import urllib.request
from pathlib import Path

import pytest

from wowread.listfile import Listfile, ensure_downloaded

CSV = (
    "1000;world/maps/azeroth/azeroth.wdt\n"
    "1001;World/Maps/Azeroth/Azeroth_32_48.adt\n"
    "2000;world/maps/kalimdor/kalimdor.wdt\r\n"
    "no-separator-here\n"
    "abc;world/maps/azeroth/broken.adt\n"
    ";world/maps/azeroth/no-id.adt\n"
    "3000;\n"
)


@pytest.fixture
def listfile_csv(tmp_path: Path) -> Path:
    path = tmp_path / "community-listfile.csv"
    path.write_text(CSV, encoding="utf-8", newline="")
    return path


def test_lookups_are_case_insensitive(listfile_csv: Path) -> None:
    names = Listfile.load(listfile_csv)

    assert names.fdid_of("world/maps/azeroth/azeroth.wdt") == 1000
    assert names.fdid_of("WORLD/MAPS/AZEROTH/AZEROTH.WDT") == 1000
    assert names.fdid_of("World/Maps/Azeroth/Azeroth_32_48.adt") == 1001
    assert names.fdid_of("world/maps/azeroth/missing.adt") is None


def test_malformed_lines_are_skipped(listfile_csv: Path) -> None:
    names = Listfile.load(listfile_csv)

    assert len(names) == 3  # the three well-formed lines, CRLF included
    assert names.fdid_of("world/maps/kalimdor/kalimdor.wdt") == 2000


def test_a_path_filter_keeps_only_the_matching_paths(listfile_csv: Path) -> None:
    names = Listfile.load(listfile_csv, path_filter=lambda lowered: lowered.startswith("world/maps/azeroth/"))

    assert len(names) == 2
    assert names.fdid_of("world/maps/kalimdor/kalimdor.wdt") is None


def test_reverse_lookup_returns_lowercase_paths_for_known_ids(listfile_csv: Path) -> None:
    names = Listfile.load(listfile_csv)

    assert names.paths_of([1001, 2000, 9999]) == {
        1001: "world/maps/azeroth/azeroth_32_48.adt",
        2000: "world/maps/kalimdor/kalimdor.wdt",
    }


def test_an_existing_cache_file_is_used_without_any_request(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cache_file = tmp_path / "listfile" / "community-listfile.csv"
    cache_file.parent.mkdir()
    cache_file.write_text(CSV, encoding="utf-8")

    def no_network(*args: object, **kwargs: object) -> None:
        raise AssertionError("the cached listfile must not be downloaded again")

    monkeypatch.setattr(urllib.request, "urlopen", no_network)

    assert ensure_downloaded(cache_file) == cache_file


def test_a_missing_cache_file_is_downloaded_once_with_the_given_headers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    requests: list[urllib.request.Request] = []

    def fake_urlopen(request: urllib.request.Request, timeout: float) -> io.BytesIO:
        requests.append(request)
        return io.BytesIO(CSV.encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    cache_file = tmp_path / "listfile" / "community-listfile.csv"
    traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"

    ensure_downloaded(cache_file, url="https://example.invalid/list.csv", headers={"traceparent": traceparent})

    assert cache_file.read_bytes() == CSV.encode("utf-8")
    assert not cache_file.with_name(cache_file.name + ".part").exists()
    (request,) = requests
    assert request.get_header("Traceparent") == traceparent
    assert request.get_header("User-agent", "").startswith("wowread/")


def test_a_failed_download_leaves_no_cache_file_behind(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken_network(request: urllib.request.Request, timeout: float) -> io.BytesIO:
        raise OSError("connection reset")

    monkeypatch.setattr(urllib.request, "urlopen", broken_network)
    cache_file = tmp_path / "community-listfile.csv"

    with pytest.raises(OSError, match="connection reset"):
        ensure_downloaded(cache_file)

    assert not cache_file.exists()
    assert not cache_file.with_name(cache_file.name + ".part").exists()
