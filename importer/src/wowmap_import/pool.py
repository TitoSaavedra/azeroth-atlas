"""Bounded submission to a process pool.

The caller produces jobs lazily (for example, reading archive entries) and the pool works on them. At most `window`
jobs are in flight, so the bytes of pending jobs never pile up in memory.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import FIRST_COMPLETED, Executor, Future, as_completed, wait
from typing import Any


def run_bounded[T](
    executor: Executor,
    function: Callable[..., Any],
    jobs: Iterable[tuple[T, tuple[Any, ...]]],
    *,
    window: int,
) -> Iterator[tuple[T, Future[Any]]]:
    """Submit `function(*args)` for each `(tag, args)` job and yield `(tag, future)` as jobs complete."""
    if window < 1:
        raise ValueError("window must be at least 1")
    pending: dict[Future[Any], T] = {}
    for tag, args in jobs:
        pending[executor.submit(function, *args)] = tag
        if len(pending) >= window:
            done, _ = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                yield pending.pop(future), future
    for future in as_completed(list(pending)):
        yield pending.pop(future), future
