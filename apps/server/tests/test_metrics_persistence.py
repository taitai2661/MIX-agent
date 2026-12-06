# ruff: noqa: S101 - this is a test module (root ruff.toml's tests/** ignore does
# not reach apps/server/tests/**).
"""Persistence and histogram coverage for the dependency-free /metrics store."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from mix_agent import config, metrics


@pytest.fixture
def store(tmp_path, monkeypatch):
    """Point the snapshot at a temp data dir and start from empty counters."""
    monkeypatch.setattr(config, "DATA", tmp_path)
    metrics.reset()
    yield tmp_path
    metrics.reset()


def test_counter_and_latency_histogram_are_recorded(store):
    metrics.observe("GET", "/api/v1/runs/{key}", 200, 0.03)
    metrics.observe("GET", "/api/v1/runs/{key}", 200, 0.2)
    metrics.observe("POST", "/api/v1/runs", 500, 1.5)

    text = metrics.render()

    assert 'mix_http_requests_total{method="GET",path="/api/v1/runs/{key}",status="200"} 2' in text
    assert 'mix_http_requests_total{method="POST",path="/api/v1/runs",status="500"} 1' in text
    assert "# TYPE mix_http_request_duration_seconds histogram" in text
    labels = 'method="GET",path="/api/v1/runs/{key}"'
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="0.005"}} 0' in text
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="0.05"}} 1' in text
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="0.25"}} 2' in text
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="+Inf"}} 2' in text
    assert f"mix_http_request_duration_seconds_sum{{{labels}}} 0.230000" in text
    assert f"mix_http_request_duration_seconds_count{{{labels}}} 2" in text
    post = 'method="POST",path="/api/v1/runs"'
    assert f'mix_http_request_duration_seconds_bucket{{{post},le="1"}} 0' in text
    assert f'mix_http_request_duration_seconds_bucket{{{post},le="2.5"}} 1' in text


def test_snapshot_round_trip_restores_counters_and_buckets(store):
    metrics.observe("GET", "/api/v1/runs/{key}", 200, 0.03)
    metrics.observe("GET", "/api/v1/runs/{key}", 500, 1.5)
    metrics.flush()

    path = store / "metrics.json"
    assert path.is_file()
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    assert snapshot["version"] == 1
    assert snapshot["durations"][0]["buckets"][-1] == 2

    metrics.reset()
    assert "mix_http_requests_total{method=" not in metrics.render()

    metrics.restore()
    text = metrics.render()
    assert 'mix_http_requests_total{method="GET",path="/api/v1/runs/{key}",status="200"} 1' in text
    labels = 'method="GET",path="/api/v1/runs/{key}"'
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="0.05"}} 1' in text
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="+Inf"}} 2' in text
    assert f"mix_http_request_duration_seconds_sum{{{labels}}} 1.530000" in text

    # New requests keep accumulating on top of the restored trend.
    metrics.observe("GET", "/api/v1/runs/{key}", 200, 0.01)
    assert (
        'mix_http_requests_total{method="GET",path="/api/v1/runs/{key}",status="200"} 2' in metrics.render()
    )


def test_corrupted_snapshot_is_ignored_without_crashing(store):
    (store / "metrics.json").write_text("{not json", encoding="utf-8")
    metrics.restore()
    assert "mix_http_requests_total{method=" not in metrics.render()

    (store / "metrics.json").write_text(
        json.dumps({"version": 99, "requests": [], "durations": []}),
        encoding="utf-8",
    )
    metrics.restore()
    assert "mix_http_requests_total{method=" not in metrics.render()

    # A well-formed envelope with a bad bucket count must not poison the store.
    (store / "metrics.json").write_text(
        json.dumps(
            {
                "version": 1,
                "requests": [],
                "durations": [
                    {
                        "method": "GET",
                        "path": "/x",
                        "sum": 1.0,
                        "count": 1,
                        "buckets": [1],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    metrics.restore()
    assert "mix_http_request_duration_seconds_bucket" not in metrics.render()


def test_concurrent_observations_are_not_lost(store):
    def record(_index):
        metrics.observe("GET", "/api/v1/runs/{key}", 200, 0.01)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(record, range(200)))

    text = metrics.render()
    assert 'mix_http_requests_total{method="GET",path="/api/v1/runs/{key}",status="200"} 200' in text
    labels = 'method="GET",path="/api/v1/runs/{key}"'
    assert f'mix_http_request_duration_seconds_bucket{{{labels},le="+Inf"}} 200' in text
