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
import sys
import time
import traceback
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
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


def add_redaction(value: str, replacement: str) -> None:
    """Replace `value` with `replacement` in every log line (used for absolute paths and secrets)."""
    if value:
        for variant in {value, value.replace("\\", "/"), value.replace("\\", "\\\\")}:
            _redactions.setdefault(variant, replacement)


def _redact(value: Any) -> Any:
    if isinstance(value, str):
        for needle, replacement in sorted(_redactions.items(), key=lambda item: -len(item[0])):
            value = value.replace(needle, replacement)
        return value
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


def configure(*, service_name: str = "wowmap-importer", level: int = logging.INFO) -> None:
    """Install the JSON handler and the SDK tracer provider. Safe to call once per process."""
    provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
    trace.set_tracer_provider(provider)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    _logger.handlers[:] = [handler]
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
