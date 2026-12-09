"""Log redaction: local paths are replaced only where they end on a path boundary, in every form they can take."""

import json
import logging
from typing import Any

import pytest

from wowmap_import import telemetry


@pytest.fixture(autouse=True)
def fresh_redactions(monkeypatch: pytest.MonkeyPatch) -> None:
    """Redactions are process-wide; each test starts with none and the previous state is restored afterwards."""
    monkeypatch.setattr(telemetry, "_redactions", {})
    monkeypatch.setattr(telemetry, "_redaction_pattern", None)


def _log_line(message: str, **fields: Any) -> dict[str, Any]:
    record = logging.LogRecord("wowmap.importer", logging.INFO, __file__, 1, message, None, None)
    record.fields = fields  # type: ignore[attr-defined]
    return json.loads(telemetry.JsonFormatter().format(record))


def test_a_path_under_the_registered_root_is_redacted() -> None:
    telemetry.add_redaction("/wow", "<WOW_ROOT>")

    line = _log_line("open /wow/Data/data.000 failed")

    assert line["event"] == "open <WOW_ROOT>/Data/data.000 failed"


def test_names_that_only_start_like_the_root_are_left_alone() -> None:
    telemetry.add_redaction("/wow", "<WOW_ROOT>")

    line = _log_line("loaded /wowmap_import/tiles and /wowread/blte.py")

    assert line["event"] == "loaded /wowmap_import/tiles and /wowread/blte.py"


def test_a_root_at_the_end_of_the_text_is_redacted() -> None:
    telemetry.add_redaction("/wow", "<WOW_ROOT>")

    assert _log_line("root is /wow")["event"] == "root is <WOW_ROOT>"


def test_windows_paths_are_redacted_with_backslashes_and_with_forward_slashes() -> None:
    telemetry.add_redaction("G:\\BattleNet\\wow", "<WOW_ROOT>")

    backslashes = _log_line("read G:\\BattleNet\\wow\\Data\\data.000")
    forward = _log_line("read G:/BattleNet/wow/Data/data.000")

    assert backslashes["event"] == "read <WOW_ROOT>\\Data\\data.000"
    assert forward["event"] == "read <WOW_ROOT>/Data/data.000"


def test_the_longest_registered_path_wins() -> None:
    telemetry.add_redaction("/wow", "<WOW_ROOT>")
    telemetry.add_redaction("/wow/Data", "<DATA>")

    assert _log_line("/wow/Data/data.000")["event"] == "<DATA>/data.000"


def test_fields_are_redacted_too_including_nested_values() -> None:
    telemetry.add_redaction("/wow", "<WOW_ROOT>")

    line = _log_line("step", path="/wow/Data", nested={"paths": ["/wow/x", "/wowread"]})

    assert line["path"] == "<WOW_ROOT>/Data"
    assert line["nested"] == {"paths": ["<WOW_ROOT>/x", "/wowread"]}


def test_an_empty_value_registers_nothing() -> None:
    telemetry.add_redaction("", "<EMPTY>")

    assert _log_line("no change here")["event"] == "no change here"


def test_each_line_is_json_with_level_and_empty_trace_ids_outside_a_span() -> None:
    line = _log_line("step.start", step="import.terrain")

    assert line["level"] == "info"
    assert line["event"] == "step.start"
    assert line["step"] == "import.terrain"
    assert line["trace_id"] is None
    assert line["span_id"] is None
    assert line["ts"].endswith("+00:00")


def test_configure_appends_the_same_json_lines_to_a_file(tmp_path) -> None:
    """The optional file sink receives the same records as stdout, one JSON object per line."""
    log_path = tmp_path / "logs" / "run.log"
    logger = logging.getLogger(telemetry.LOGGER_NAME)
    previous = list(logger.handlers)
    try:
        telemetry.configure(log_file=log_path)
        telemetry.log(logging.INFO, "foliage.test", value=7)
        for handler in logger.handlers:
            handler.flush()
        lines = log_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 1
        payload = json.loads(lines[0])
        assert payload["event"] == "foliage.test"
        assert payload["level"] == "info"
        assert payload["value"] == 7
    finally:
        for handler in logger.handlers:
            handler.close()
        logger.handlers[:] = previous
