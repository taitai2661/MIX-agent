"""Dependency-free request metrics for the Docker edition.

Prometheus is not a dependency and a single-process deployment does not need a
full tracing stack, but "how many 5xx did we return in the last hour" should
not require grepping logs.  This keeps counters and a request-latency histogram
in memory, renders the Prometheus text format at ``/metrics``, and mirrors the
state into a JSON snapshot under ``config.DATA`` so long-term trends survive a
restart.

Labels come from the matched route template (``/api/v1/runs/{key}``) recorded
by FastAPI in ``scope["route"]``, so individual ids and arbitrary unmatched
URLs cannot grow the label set.

Concurrency: sync endpoints run in a threadpool while middleware runs on the
event loop, so every mutation/restore/snapshot happens under ``_LOCK``.  The
snapshot is best-effort and assumes a single process (the compose default);
multiple workers would each write the same file and the last writer would win.
"""

from __future__ import annotations

import atexit
import json
import logging
import math
import os
import threading
import time
from collections import Counter
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from mix_agent import config

_LOCK = threading.Lock()
_REQUESTS: Counter[tuple[str, str, int]] = Counter()
_DURATION_SUM: dict[tuple[str, str], float] = {}
_DURATION_COUNT: Counter[tuple[str, str]] = Counter()
# Prometheus' conventional explicit buckets, plus the implicit +Inf bucket.
_HISTOGRAM_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0)
_HISTOGRAM: dict[tuple[str, str], list[int]] = {}
_STARTED = time.time()

_SNAPSHOT_VERSION = 1
_SNAPSHOT_NAME = "metrics.json"
_RESTORED = False
_DIRTY = False
_LAST_FLUSH = time.monotonic()
# Avoid a blocking disk write on every request; a scrape or process exit also
# flushes, so the window of lost observations is bounded by this interval.
_FLUSH_INTERVAL_SECONDS = 5.0
_LOGGER = logging.getLogger(__name__)


def _snapshot_path() -> Path:
    """Resolve at call time so tests can point the store at a temp data dir."""
    return config.DATA / _SNAPSHOT_NAME


def route_label(scope: Mapping[str, Any]) -> str:
    """Label a request by its *route template*, never by the raw URL.

    Using ``request.url.path`` let any anonymous caller create an unbounded
    number of counter series just by requesting random paths (``/api/v1/x1``,
    ``/api/v1/x2`` ...).  FastAPI writes the matched route into
    ``scope["route"]``, so the template (``/api/v1/runs/{key}``) is both
    bounded and useful.  Unmatched requests are collapsed into one bucket.
    """
    route = scope.get("route")
    template = getattr(route, "path", "") or ""
    # The SPA catch-all is ``/{path:path}``; it is a single bucket, not a place
    # to keep the literal template.
    if template.startswith("/{"):
        return "/spa"
    return template or "/other"


def observe(method: str, path: str, status: int, seconds: float) -> None:
    """Record one request. ``path`` must already be bounded (a route
    template, ``/spa``, ``/other`` or ``/middleware``); it is used as-is so
    the emitted label is the endpoint the caller intended, not a truncated
    prefix."""
    global _DIRTY
    key = (method, path)
    with _LOCK:
        _ensure_restored_locked()
        _REQUESTS[(method, path, status)] += 1
        _DURATION_SUM[key] = _DURATION_SUM.get(key, 0.0) + seconds
        _DURATION_COUNT[key] += 1
        buckets = _HISTOGRAM.setdefault(key, [0] * (len(_HISTOGRAM_BUCKETS) + 1))
        for index, bound in enumerate(_HISTOGRAM_BUCKETS):
            if seconds <= bound:
                buckets[index] += 1
        buckets[-1] += 1  # +Inf: every observation
        _DIRTY = True
        if time.monotonic() - _LAST_FLUSH >= _FLUSH_INTERVAL_SECONDS:
            _flush_locked()


def reset() -> None:
    """Clear in-memory metrics (used by tests); the snapshot is left alone."""
    global _RESTORED, _DIRTY
    with _LOCK:
        _REQUESTS.clear()
        _DURATION_SUM.clear()
        _DURATION_COUNT.clear()
        _HISTOGRAM.clear()
        # Do not immediately load the old snapshot into a freshly reset store.
        _RESTORED = True
        _DIRTY = False


def _snapshot_locked() -> dict[str, Any]:
    return {
        "version": _SNAPSHOT_VERSION,
        "requests": [
            {"method": method, "path": path, "status": status, "count": count}
            for (method, path, status), count in sorted(_REQUESTS.items())
        ],
        "durations": [
            {
                "method": method,
                "path": path,
                "sum": _DURATION_SUM[(method, path)],
                "count": _DURATION_COUNT[(method, path)],
                "buckets": list(
                    _HISTOGRAM.get(
                        (method, path),
                        [0] * (len(_HISTOGRAM_BUCKETS) + 1),
                    )
                ),
            }
            for method, path in sorted(_DURATION_SUM)
        ],
    }


def _flush_locked() -> None:
    """Write the snapshot atomically. Caller holds ``_LOCK``."""
    global _DIRTY, _LAST_FLUSH
    if not _DIRTY:
        return
    path = _snapshot_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        tmp.write_text(
            json.dumps(_snapshot_locked(), sort_keys=True, separators=(",", ":")),
            encoding="utf-8",
        )
        os.replace(tmp, path)
    except OSError:
        # Metrics must never break a request or a scrape.
        _LOGGER.warning("metrics: could not persist %s", path, exc_info=True)
    else:
        _DIRTY = False
        _LAST_FLUSH = time.monotonic()


def flush() -> None:
    """Persist the current counters/histograms to the configured data dir."""
    with _LOCK:
        _flush_locked()


atexit.register(flush)


def _valid_text(value: Any) -> str:
    if not isinstance(value, str) or not value or "\x00" in value:
        raise ValueError("invalid label")
    return value


def _valid_count(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("invalid counter")
    return value


def _valid_seconds(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("invalid duration")
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise ValueError("invalid duration")
    return number


def _restore_locked(force: bool = False) -> None:
    """Load a snapshot once. Caller holds ``_LOCK``.

    Corrupt or unfamiliar snapshots are ignored (with a warning) instead of
    taking down the server at startup. ``force`` is for an explicit ``restore()``
    call (e.g. a test pointing the store at a new data directory).
    """
    global _RESTORED
    if _RESTORED and not force:
        return
    _RESTORED = True
    path = _snapshot_path()
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return
    except (OSError, UnicodeDecodeError):
        _LOGGER.warning("metrics: cannot read snapshot %s", path, exc_info=True)
        return
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        _LOGGER.warning("metrics: ignoring corrupted snapshot %s", path)
        return
    if not isinstance(data, dict) or data.get("version") != _SNAPSHOT_VERSION:
        _LOGGER.warning("metrics: ignoring unfamiliar snapshot in %s", path)
        return
    rows = data.get("requests")
    durations = data.get("durations")
    if not isinstance(rows, list) or not isinstance(durations, list):
        _LOGGER.warning("metrics: ignoring malformed snapshot in %s", path)
        return
    requests: Counter[tuple[str, str, int]] = Counter()
    duration_sum: dict[tuple[str, str], float] = {}
    duration_count: Counter[tuple[str, str]] = Counter()
    histogram: dict[tuple[str, str], list[int]] = {}
    width = len(_HISTOGRAM_BUCKETS) + 1
    try:
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid request row")
            requests[
                (
                    _valid_text(row["method"]),
                    _valid_text(row["path"]),
                    _valid_count(row["status"]),
                )
            ] += _valid_count(row["count"])
        for row in durations:
            if not isinstance(row, dict):
                raise ValueError("invalid duration row")
            key = (_valid_text(row["method"]), _valid_text(row["path"]))
            bucket_values = row["buckets"]
            if not isinstance(bucket_values, list) or len(bucket_values) != width:
                raise ValueError("invalid histogram buckets")
            duration_sum[key] = _valid_seconds(row["sum"])
            duration_count[key] = _valid_count(row["count"])
            histogram[key] = [_valid_count(value) for value in bucket_values]
    except (KeyError, TypeError, ValueError):
        _LOGGER.warning("metrics: ignoring malformed snapshot in %s", path)
        return
    _REQUESTS.clear()
    _REQUESTS.update(requests)
    _DURATION_SUM.clear()
    _DURATION_SUM.update(duration_sum)
    _DURATION_COUNT.clear()
    _DURATION_COUNT.update(duration_count)
    _HISTOGRAM.clear()
    _HISTOGRAM.update(histogram)


def _ensure_restored_locked() -> None:
    if not _RESTORED:
        _restore_locked()


def restore() -> None:
    """Explicitly restore the snapshot (normally done lazily on first use)."""
    with _LOCK:
        _restore_locked(force=True)


def _label(value: Any) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def render() -> str:
    lines = [
        "# HELP mix_http_requests_total HTTP requests by method, path and status.",
        "# TYPE mix_http_requests_total counter",
    ]
    with _LOCK:
        _ensure_restored_locked()
        # A scrape is a natural checkpoint: persist without waiting for the
        # interval timer so the numbers a user sees are the numbers on disk.
        _flush_locked()
        started = _STARTED
        requests = list(_REQUESTS.items())
        duration_sum = list(_DURATION_SUM.items())
        duration_count = list(_DURATION_COUNT.items())
        histogram = {key: list(values) for key, values in _HISTOGRAM.items()}
    for (method, path, status), count in sorted(requests):
        lines.append(
            f'mix_http_requests_total{{method="{_label(method)}",path="{_label(path)}",status="{status}"}} {count}'
        )
    lines.extend(
        [
            "# HELP mix_http_request_duration_seconds Request duration in seconds.",
            "# TYPE mix_http_request_duration_seconds histogram",
        ]
    )
    width = len(_HISTOGRAM_BUCKETS) + 1
    for (method, path), total in sorted(duration_sum):
        labels = f'method="{_label(method)}",path="{_label(path)}"'
        counts = histogram.get((method, path), [0] * width)
        for index, bound in enumerate(_HISTOGRAM_BUCKETS):
            lines.append(
                f'mix_http_request_duration_seconds_bucket{{{labels},le="{bound:g}"}} {counts[index]}'
            )
        lines.append(f'mix_http_request_duration_seconds_bucket{{{labels},le="+Inf"}} {counts[width - 1]}')
        lines.append(f"mix_http_request_duration_seconds_sum{{{labels}}} {total:.6f}")
    for (method, path), count in sorted(duration_count):
        labels = f'method="{_label(method)}",path="{_label(path)}"'
        lines.append(f"mix_http_request_duration_seconds_count{{{labels}}} {count}")
    lines.extend(
        [
            "# HELP mix_process_uptime_seconds Process uptime.",
            "# TYPE mix_process_uptime_seconds gauge",
            f"mix_process_uptime_seconds {max(0.0, time.time() - started):.3f}",
        ]
    )
    return "\n".join(lines) + "\n"
