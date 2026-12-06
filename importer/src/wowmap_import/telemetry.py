"""JSON logs and tracing for the importer.

- One root span per run (`step("import.terrain")`) and one child span per step.
- Every log line is a JSON object with `ts`, `level`, `event`, `trace_id` and `span_id` (taken from the active span),
  plus the fields passed by the caller. Errors carry `error_type`, `error_message` and `stack`.
- Outgoing HTTP calls get a W3C `traceparent` header (see `outgoing_headers`).
- Nothing here reads secrets. Callers must not pass connection strings or tokens as fields.
"""

from __future__ import annotations

import json
import logging
import re
import sys
import time
import traceback
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from opentelemetry import trace
from opentelemetry.propagate import inject
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace import Span

LOGGER_NAME = "wowmap.importer"
_TRACER_NAME = "wowmap.importer"
_logger = logging.getLogger(LOGGER_NAME)
_redactions: dict[str, str] = {}
_redaction_pattern: re.Pattern[str] | None = None
# A redacted value must end on a path boundary: a separator, a quote, whitespace, punctuation or the end of the
# text. Without it, "/wow" would also match inside "/wowmap_import" or "/wowread".
_PATH_BOUNDARY = r"(?=[\\/\"'\s),;:]|\Z)"


def add_redaction(value: str, replacement: str) -> None:
    """Replace `value` with `replacement` in every log line (used for absolute paths and secrets)."""
    global _redaction_pattern
    if not value:
        return
    # Paths appear with either separator, and I/O error messages escape backslashes, so register every form.
    forward = value.replace("\\", "/")
    backward = value.replace("/", "\\")
    for form in {value, forward, backward}:
        for variant in {form, form.replace("\\", "\\\\")}:
            _redactions.setdefault(variant, replacement)
    alternatives = sorted(_redactions, key=len, reverse=True)
    _redaction_pattern = re.compile("(" + "|".join(re.escape(item) for item in alternatives) + ")" + _PATH_BOUNDARY)


def _redact_text(text: str) -> str:
    if _redaction_pattern is None:
        return text
    return _redaction_pattern.sub(lambda match: _redactions[match.group(1)], text)


def _redact(value: Any) -> Any:
    if isinstance(value, str):
        return _redact_text(value)
    if isinstance(value, dict):
        return {key: _redact(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [_redact(item) for item in value]
    return value


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        context = trace.get_current_span().get_span_context()
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "event": record.getMessage(),
            "trace_id": format(context.trace_id, "032x") if context.is_valid else None,
            "span_id": format(context.span_id, "016x") if context.is_valid else None,
        }
        payload.update(getattr(record, "fields", {}))
        return json.dumps(_redact(payload), default=str)


def configure(
    *,
    service_name: str = "wowmap-importer",
    level: int = logging.INFO,
    log_file: Path | None = None,
) -> None:
    """Install the JSON handler and the SDK tracer provider. Safe to call once per process.

    Args:
        service_name: OpenTelemetry resource name.
        level: Minimum level for the importer logger.
        log_file: Optional JSONL file that receives the same lines as stdout (append mode). Used by the import log
            viewer; the parent directory is created when missing.
    """
    provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
    trace.set_tracer_provider(provider)
    handlers: list[logging.Handler] = []
    stream = logging.StreamHandler(sys.stdout)
    stream.setFormatter(JsonFormatter())
    handlers.append(stream)
    if log_file is not None:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        file_handler = logging.FileHandler(log_file, mode="a", encoding="utf-8")
        file_handler.setFormatter(JsonFormatter())
        handlers.append(file_handler)
    _logger.handlers[:] = handlers
    _logger.setLevel(level)
    _logger.propagate = False


def log(level: int, event: str, **fields: Any) -> None:
    _logger.log(level, event, extra={"fields": fields})


def outgoing_headers() -> dict[str, str]:
    """Headers that carry the active trace context to another process (W3C `traceparent`/`tracestate`)."""
    headers: dict[str, str] = {}
    inject(headers)
    return headers


@contextmanager
def step(name: str, **attributes: Any) -> Iterator[Span]:
    """Run a named step inside its own span, logging start, end, duration, or the error with its stack."""
    tracer = trace.get_tracer(_TRACER_NAME)
    started = time.perf_counter()
    with tracer.start_as_current_span(name, attributes={k: str(v) for k, v in attributes.items()}) as span:
        log(logging.INFO, "step.start", step=name, **attributes)
        try:
            yield span
        except BaseException as exc:
            log(
                logging.ERROR,
                "step.error",
                step=name,
                duration_ms=_elapsed_ms(started),
                error_type=type(exc).__name__,
                error_message=str(exc),
                stack="".join(traceback.format_exception(exc)),
            )
            raise
        log(logging.INFO, "step.end", step=name, duration_ms=_elapsed_ms(started))


def _elapsed_ms(started: float) -> float:
    return round((time.perf_counter() - started) * 1000, 1)
