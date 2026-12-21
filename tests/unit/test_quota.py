import json

import pytest
from mix_agent.providers import quota
from mix_agent.providers.adapters import Adapter


class _Response:
    def __init__(self, status, payload):
        self.status_code = status
        self._payload = payload
        self.is_success = 200 <= status < 300

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _Client:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def get(self, url, headers=None):
        self.calls.append((url, headers))
        payload = self.routes[url]
        if isinstance(payload, list):
            payload = payload.pop(0)
        return payload


def _patch_client(monkeypatch, routes):
    client = _Client(routes)
    monkeypatch.setattr(quota, "provider_http_client", lambda *args, **kwargs: client)
    return client


def test_usage_url_is_derived_from_the_configured_endpoint():
    assert quota.usage_url("https://opencode.ai/zen/go/v1") == "https://opencode.ai/zen/go/v1/usage"
    assert quota.usage_url("https://opencode.ai/zen/v1/") == "https://opencode.ai/zen/v1/usage"
    assert (
        quota.usage_url("https://opencode.ai/zen/v1/chat/completions") == "https://opencode.ai/zen/v1/usage"
    )
    assert quota.usage_url("https://opencode.ai/zen/go/v1/messages") == "https://opencode.ai/zen/go/v1/usage"


def test_openrouter_urls_follow_the_base_url():
    assert quota.openrouter_urls("https://openrouter.ai/api/v1") == (
        "https://openrouter.ai/api/v1/key",
        "https://openrouter.ai/api/v1/credits",
    )
    assert quota.openrouter_urls("https://openrouter.ai/api/v1/chat/completions") == (
        "https://openrouter.ai/api/v1/key",
        "https://openrouter.ai/api/v1/credits",
    )


def test_normalize_opencode_windows_and_limits():
    snapshot = quota.normalize_opencode(
        {
            "usage": {
                "rolling": {"status": "ok", "percent": 12.5, "resetsAt": "2026-12-16T12:00:00Z"},
                "weekly": {"status": "ok", "percent": 45, "resetsAt": "2026-12-20T00:00:00Z"},
                "monthly": {"status": "limited", "percent": 120, "resetsAt": "2027-01-01T00:00:00Z"},
            }
        },
        "opencode-go",
        captured_at=1765800000,
    )
    assert snapshot["plan_type"] == "OpenCode Go"
    assert snapshot["limit_reached"] is True
    assert [w["id"] for w in snapshot["windows"]] == ["rolling", "weekly", "monthly"]
    assert snapshot["windows"][0]["used_percent"] == 12.5
    assert snapshot["windows"][0]["window_minutes"] == 300
    assert snapshot["windows"][0]["resets_at"] == 1797422400
    assert snapshot["windows"][2]["used_percent"] == 100.0
    assert snapshot["credits"] is None


def test_normalize_opencode_rejects_an_empty_payload():
    with pytest.raises(quota.QuotaError) as excinfo:
        quota.normalize_opencode({"usage": {}}, "opencode-go")
    assert excinfo.value.code == "quota_failed"


def test_normalize_openrouter_reads_amounts_limits_and_credits():
    snapshot = quota.normalize_openrouter(
        {
            "data": {
                "limit": 50.0,
                "limit_remaining": 12.5,
                "limit_reset": "monthly",
                "usage": 37.5,
                "usage_daily": 2.5,
                "usage_weekly": 10.0,
                "usage_monthly": 37.5,
            }
        },
        {"data": {"total_credits": 100.0, "total_usage": 37.5}},
        captured_at=1765800000,
    )
    assert snapshot["plan_type"] == "OpenRouter"
    assert snapshot["credits"] == {"has_credits": True, "unlimited": False, "balance": "62.50"}
    assert snapshot["limit_reached"] is False
    daily, weekly, monthly = snapshot["windows"]
    assert daily["used_amount"] == 2.5 and daily["limit_amount"] is None
    assert daily["used_percent"] == 0.0
    assert monthly["limit_amount"] == 50.0
    assert monthly["used_percent"] == 75.0
    assert weekly["id"] == "weekly"


def test_normalize_openrouter_marks_a_reached_key_limit():
    snapshot = quota.normalize_openrouter(
        {"data": {"limit": 10, "limit_remaining": 0, "limit_reset": "daily", "usage_daily": 10}}
    )
    assert snapshot["limit_reached"] is True
    assert snapshot["windows"][0]["used_percent"] == 100.0
    # /credits was unavailable, so the remaining key limit is the fallback.
    assert snapshot["credits"]["balance"] == "0.00"


@pytest.mark.asyncio
async def test_fetch_key_quota_sends_bearer_and_caches(monkeypatch):
    quota.clear_cache()
    client = _patch_client(
        monkeypatch,
        {
            "https://opencode.ai/zen/go/v1/usage": _Response(
                200,
                {
                    "usage": {
                        "rolling": {"status": "ok", "percent": 10, "resetsAt": "2026-12-16T12:00:00Z"},
                        "weekly": {"status": "ok", "percent": 20, "resetsAt": "2026-12-20T00:00:00Z"},
                    }
                },
            )
        },
    )
    first = await quota.fetch_key_quota(
        "opencode-go", "provider-1", "https://opencode.ai/zen/go/v1", "secret-key"
    )
    second = await quota.fetch_key_quota(
        "opencode-go", "provider-1", "https://opencode.ai/zen/go/v1", "secret-key"
    )
    assert first == second
    assert len(client.calls) == 1
    url, headers = client.calls[0]
    assert url == "https://opencode.ai/zen/go/v1/usage"
    assert headers["Authorization"] == "Bearer secret-key"

    forced = await quota.fetch_key_quota(
        "opencode-go", "provider-1", "https://opencode.ai/zen/go/v1", "secret-key", force=True
    )
    assert forced["windows"] == first["windows"]
    assert len(client.calls) == 2


@pytest.mark.asyncio
async def test_fetch_key_quota_classifies_auth_and_keeps_the_last_snapshot_on_transient_errors(monkeypatch):
    quota.clear_cache()
    url = "https://opencode.ai/zen/v1/usage"
    _patch_client(
        monkeypatch,
        {
            url: [
                _Response(
                    200,
                    {"usage": {"rolling": {"status": "ok", "percent": 10, "resetsAt": ""}}},
                ),
                _Response(503, {}),
            ]
        },
    )
    first = await quota.fetch_key_quota(
        "opencode-zen", "provider-2", "https://opencode.ai/zen/v1", "secret-key"
    )
    fallback = await quota.fetch_key_quota(
        "opencode-zen", "provider-2", "https://opencode.ai/zen/v1", "secret-key", force=True
    )
    assert fallback == first

    _patch_client(monkeypatch, {url: _Response(401, {})})
    with pytest.raises(quota.QuotaError) as excinfo:
        await quota.fetch_key_quota("opencode-zen", "provider-3", "https://opencode.ai/zen/v1", "bad-key")
    assert excinfo.value.code == "quota_auth_failed"


@pytest.mark.asyncio
async def test_fetch_key_quota_requires_a_key_and_a_supported_preset(monkeypatch):
    with pytest.raises(quota.QuotaError) as missing:
        await quota.fetch_key_quota("opencode-go", "provider-4", "https://opencode.ai/zen/go/v1", None)
    assert missing.value.code == "quota_unavailable"
    with pytest.raises(quota.QuotaError) as unsupported:
        await quota.fetch_key_quota("openai", "provider-5", "https://api.openai.com/v1", "key")
    assert unsupported.value.code == "quota_unavailable"


@pytest.mark.asyncio
async def test_fetch_openrouter_uses_key_and_credits(monkeypatch):
    quota.clear_cache()
    client = _patch_client(
        monkeypatch,
        {
            "https://openrouter.ai/api/v1/key": _Response(
                200, {"data": {"limit": None, "usage_daily": 1.25, "usage_monthly": 9.5}}
            ),
            "https://openrouter.ai/api/v1/credits": _Response(
                200, {"data": {"total_credits": 20.0, "total_usage": 9.5}}
            ),
        },
    )
    snapshot = await quota.fetch_key_quota(
        "openrouter", "provider-6", "https://openrouter.ai/api/v1", "router-key"
    )
    assert [call[0] for call in client.calls] == [
        "https://openrouter.ai/api/v1/key",
        "https://openrouter.ai/api/v1/credits",
    ]
    assert snapshot["credits"]["balance"] == "10.50"
    assert [w["id"] for w in snapshot["windows"]] == ["daily", "monthly"]


@pytest.mark.asyncio
async def test_fetch_openrouter_keeps_windows_when_credits_fails(monkeypatch):
    quota.clear_cache()
    _patch_client(
        monkeypatch,
        {
            "https://openrouter.ai/api/v1/key": _Response(
                200, {"data": {"limit": 5, "limit_remaining": 4, "limit_reset": "daily", "usage_daily": 1}}
            ),
            "https://openrouter.ai/api/v1/credits": _Response(500, {}),
        },
    )
    snapshot = await quota.fetch_key_quota(
        "openrouter", "provider-7", "https://openrouter.ai/api/v1", "router-key"
    )
    assert snapshot["windows"][0]["used_percent"] == 20.0
    assert snapshot["credits"]["balance"] == "4.00"


@pytest.mark.asyncio
async def test_adapter_quota_dispatches_by_preset(monkeypatch):
    quota.clear_cache()
    calls = []

    async def fake_fetch(preset_id, provider_id, base_url, key, allow_private, force=False):
        calls.append((preset_id, provider_id, base_url, key, allow_private, force))
        return {
            "plan_type": preset_id,
            "captured_at": "",
            "windows": [],
            "credits": None,
            "limit_reached": False,
        }

    monkeypatch.setattr(quota, "fetch_key_quota", fake_fetch)
    adapter = Adapter(
        {
            "id": "provider-8",
            "kind": "compatible",
            "preset_id": "opencode-go",
            "base_url": "https://opencode.ai/zen/go/v1",
            "extra_config": {},
            "allow_private": False,
        },
        "go-key",
    )
    snapshot = await adapter.quota(force=True)
    assert snapshot["plan_type"] == "opencode-go"
    assert calls == [("opencode-go", "provider-8", "https://opencode.ai/zen/go/v1", "go-key", False, True)]

    plain = Adapter(
        {
            "kind": "openai",
            "preset_id": "openai",
            "base_url": "https://api.openai.com/v1",
            "extra_config": {},
        },
        "openai-key",
    )
    assert await plain.quota() is None


def test_reset_seconds_accepts_iso_and_epoch_values():
    assert quota._reset_seconds("2026-12-16T12:00:00Z") == 1797422400
    assert quota._reset_seconds("2026-12-16T12:00:00+00:00") == 1797422400
    assert quota._reset_seconds(1797422400) == 1797422400
    assert quota._reset_seconds(1797422400000) == 1797422400
    assert quota._reset_seconds("not-a-date") == 0
    assert quota._reset_seconds(None) == 0


def test_json_dumps_is_not_needed():
    # Sanity: the payload helpers never echo the API key into a snapshot.
    snapshot = quota.normalize_opencode(
        {"usage": {"rolling": {"percent": "5", "resetsAt": 1797422400}}}, "opencode-zen"
    )
    assert "key" not in json.dumps(snapshot).lower()


@pytest.mark.asyncio
async def test_fetch_key_quota_cache_key_includes_key_digest_and_base_url(monkeypatch):
    quota.clear_cache()

    def ok(percent):
        return _Response(
            200,
            {"usage": {"rolling": {"status": "ok", "percent": percent, "resetsAt": ""}}},
        )

    base_a = "https://opencode.ai/zen/go/v1"
    base_b = "https://alt.example/v1"
    client = _patch_client(
        monkeypatch,
        {
            base_a + "/usage": [ok(10), ok(20)],
            base_b + "/usage": [ok(30)],
        },
    )
    first = await quota.fetch_key_quota("opencode-go", "provider-a", base_a, "key-one")
    assert first["windows"][0]["used_percent"] == 10.0
    assert len(client.calls) == 1

    same = await quota.fetch_key_quota("opencode-go", "provider-a", base_a, "key-one")
    assert same == first
    assert len(client.calls) == 1

    rotated = await quota.fetch_key_quota("opencode-go", "provider-a", base_a, "key-two")
    assert rotated["windows"][0]["used_percent"] == 20.0
    assert len(client.calls) == 2

    moved = await quota.fetch_key_quota("opencode-go", "provider-a", base_b, "key-one")
    assert moved["windows"][0]["used_percent"] == 30.0
    assert len(client.calls) == 3

    # Raw credentials must never be part of cache keys or stored snapshots.
    dump = repr(quota._CACHE) + repr(quota._NEGATIVE_CACHE)
    assert "key-one" not in dump
    assert "key-two" not in dump


@pytest.mark.asyncio
async def test_clear_cache_matches_provider_id_exactly(monkeypatch):
    quota.clear_cache()

    def ok(percent):
        return _Response(
            200,
            {"usage": {"rolling": {"status": "ok", "percent": percent, "resetsAt": ""}}},
        )

    url = "https://opencode.ai/zen/go/v1/usage"
    client = _patch_client(monkeypatch, {url: [ok(1), ok(2), ok(3)]})
    base = "https://opencode.ai/zen/go/v1"
    await quota.fetch_key_quota("opencode-go", "provider", base, "key")
    await quota.fetch_key_quota("opencode-go", "provider-extra", base, "key")
    assert len(client.calls) == 2

    quota.clear_cache("provider")
    assert all(key.provider_id != "provider" for key in quota._CACHE)
    assert any(key.provider_id == "provider-extra" for key in quota._CACHE)

    refreshed = await quota.fetch_key_quota("opencode-go", "provider", base, "key")
    unchanged = await quota.fetch_key_quota("opencode-go", "provider-extra", base, "key")
    assert refreshed["windows"][0]["used_percent"] == 3.0
    assert unchanged["windows"][0]["used_percent"] == 2.0
    assert len(client.calls) == 3

    quota.clear_cache()
    assert not quota._CACHE
    assert not quota._NEGATIVE_CACHE


@pytest.mark.asyncio
async def test_negative_cache_stops_upstream_hammering_and_force_bypasses(monkeypatch):
    quota.clear_cache()
    url = "https://opencode.ai/zen/go/v1/usage"
    client = _patch_client(
        monkeypatch,
        {
            url: [
                _Response(429, {}),
                _Response(
                    200,
                    {"usage": {"rolling": {"status": "ok", "percent": 12, "resetsAt": ""}}},
                ),
            ]
        },
    )
    base = "https://opencode.ai/zen/go/v1"
    with pytest.raises(quota.QuotaError) as first:
        await quota.fetch_key_quota("opencode-go", "provider-neg", base, "secret-key")
    assert first.value.code == "quota_rate_limited"
    assert len(client.calls) == 1

    # A repeated GET within the negative TTL must not reach the upstream again.
    with pytest.raises(quota.QuotaError) as repeated:
        await quota.fetch_key_quota("opencode-go", "provider-neg", base, "secret-key")
    assert repeated.value.code == "quota_rate_limited"
    assert len(client.calls) == 1

    # Force refresh bypasses the negative cache and clears it on success.
    fresh = await quota.fetch_key_quota("opencode-go", "provider-neg", base, "secret-key", force=True)
    assert fresh["windows"][0]["used_percent"] == 12.0
    assert len(client.calls) == 2
    cached = await quota.fetch_key_quota("opencode-go", "provider-neg", base, "secret-key")
    assert cached == fresh
    assert len(client.calls) == 2


@pytest.mark.asyncio
async def test_negative_cache_is_bypassed_repeatedly_by_force(monkeypatch):
    quota.clear_cache()
    url = "https://opencode.ai/zen/v1/usage"
    client = _patch_client(monkeypatch, {url: [_Response(503, {}), _Response(503, {})]})
    base = "https://opencode.ai/zen/v1"
    with pytest.raises(quota.QuotaError):
        await quota.fetch_key_quota("opencode-zen", "provider-force", base, "secret-key")
    with pytest.raises(quota.QuotaError):
        await quota.fetch_key_quota("opencode-zen", "provider-force", base, "secret-key", force=True)
    assert len(client.calls) == 2


def test_negative_cache_expires_after_ttl():
    quota.clear_cache()
    key = quota._cache_key("opencode-go", "provider-exp", "https://opencode.ai/zen/go/v1", "key")
    error = quota.QuotaError("quota_failed")
    quota._write_negative(key, error)
    captured_at = quota._NEGATIVE_CACHE[key][0]
    assert quota._read_negative(key, captured_at + quota.QUOTA_NEGATIVE_TTL_SECONDS - 0.01) is error
    assert quota._read_negative(key, captured_at + quota.QUOTA_NEGATIVE_TTL_SECONDS) is None
    assert key not in quota._NEGATIVE_CACHE


@pytest.mark.asyncio
async def test_negative_cache_keeps_last_snapshot_fallback(monkeypatch):
    quota.clear_cache()
    url = "https://opencode.ai/zen/go/v1/usage"
    client = _patch_client(
        monkeypatch,
        {
            url: [
                _Response(
                    200,
                    {"usage": {"rolling": {"status": "ok", "percent": 5, "resetsAt": ""}}},
                ),
                _Response(503, {}),
            ]
        },
    )
    base = "https://opencode.ai/zen/go/v1"
    first = await quota.fetch_key_quota("opencode-go", "provider-stale", base, "secret-key")
    key = quota._cache_key("opencode-go", "provider-stale", base, "secret-key")
    # Expire the fresh TTL while keeping the timestamp inside the max-age window.
    quota._CACHE[key] = (
        quota.time.time() - quota.QUOTA_CACHE_TTL_SECONDS - 1,
        first,
    )
    fallback = await quota.fetch_key_quota("opencode-go", "provider-stale", base, "secret-key")
    assert fallback == first
    assert len(client.calls) == 2
    negative_fallback = await quota.fetch_key_quota("opencode-go", "provider-stale", base, "secret-key")
    assert negative_fallback == first
    assert len(client.calls) == 2


@pytest.mark.parametrize(
    "value",
    [
        float("nan"),
        float("inf"),
        float("-inf"),
        "NaN",
        "Infinity",
        "-Infinity",
        "1e999",
        "not-a-number",
        True,
        None,
    ],
)
def test_number_rejects_non_finite_and_malformed_values(value):
    assert quota._number(value) is None


def test_number_accepts_finite_numbers_and_strings():
    assert quota._number(12.5) == 12.5
    assert quota._number(" 3.5 ") == 3.5


@pytest.mark.parametrize(
    "value",
    [
        float("nan"),
        float("inf"),
        float("-inf"),
        "NaN",
        "Infinity",
        "-Infinity",
        "1e999",
        -1,
        -1000,
        -1000.5,
        "-1",
        "-Infinity",
        "1969-12-31T23:59:59Z",
        "not-a-date",
    ],
)
def test_reset_seconds_clamps_negative_and_non_finite_values(value):
    assert quota._reset_seconds(value) == 0


def test_normalize_opencode_skips_non_finite_percentages():
    snapshot = quota.normalize_opencode(
        {
            "usage": {
                "rolling": {"status": "ok", "percent": "NaN"},
                "weekly": {"status": "ok", "percent": float("inf")},
                "monthly": {"status": "ok", "percent": 25},
            }
        },
        "opencode-go",
        captured_at=1765800000,
    )
    assert [window["id"] for window in snapshot["windows"]] == ["monthly"]
    with pytest.raises(quota.QuotaError) as excinfo:
        quota.normalize_opencode({"usage": {"rolling": {"percent": float("nan")}}}, "opencode-go")
    assert excinfo.value.code == "quota_failed"
