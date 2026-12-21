"""Usage-quota fetchers for API-key providers.

ChatGPT/Codex keeps its own OAuth-aware implementation in ``chatgpt.py``.
This module covers presets whose usage windows can be read with an ordinary
API key (OpenCode Go, OpenCode Zen and OpenRouter). Every fetcher normalizes
its payload into the same ``QuotaView`` shape so the routes and UI stay
provider-agnostic.
"""

from __future__ import annotations

import hashlib
import math
import time
from dataclasses import dataclass
from datetime import UTC, datetime

from mix_agent.providers.http_transport import provider_http_client

QUOTA_CACHE_TTL_SECONDS = 60
QUOTA_CACHE_MAX_AGE_SECS = 3600
# A failed upstream call is retried by the web fetch layer (429/5xx). Remember
# the failure briefly so user retries cannot amplify load on the quota API.
QUOTA_NEGATIVE_TTL_SECONDS = 20

# Presets whose quota is read with an API key rather than an OAuth session.
KEY_PRESETS = frozenset({"opencode-go", "opencode-zen", "openrouter"})
PRESET_NAMES = {
    "opencode-go": "OpenCode Go",
    "opencode-zen": "OpenCode Zen",
    "openrouter": "OpenRouter",
}

# OpenCode Go / Zen publish percent consumed per billing window.
_OPENCODE_WINDOWS = (
    ("rolling", "rolling", 300, 18000),
    ("weekly", "weekly", 10080, 604800),
    ("monthly", "monthly", 43200, 2592000),
)
# OpenRouter reports spend (USD) per calendar window, not a percentage.
_OPENROUTER_WINDOWS = (
    ("daily", "usage_daily", 1440, 86400),
    ("weekly", "usage_weekly", 10080, 604800),
    ("monthly", "usage_monthly", 43200, 2592000),
)

_LIMITED_STATUSES = {"limited", "exceeded", "reached", "blocked", "over_limit"}
_NEGATIVE_CACHE_CODES = frozenset({"quota_rate_limited", "quota_failed"})


class QuotaError(Exception):
    """A classified quota failure that survives the HTTP boundary."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


@dataclass(frozen=True)
class _CacheKey:
    """Structured cache identity; never contains the raw API key."""

    preset_id: str
    provider_id: str
    base_url: str
    key_digest: str


# Cache: structured key -> (captured monotonic wall time, normalized snapshot).
_CACHE: dict[_CacheKey, tuple[float, dict]] = {}
# Negative cache: structured key -> (captured time, classified failure).
_NEGATIVE_CACHE: dict[_CacheKey, tuple[float, QuotaError]] = {}


def _cache_key(preset_id: str, provider_id: str | None, base_url: str, key: str) -> _CacheKey:
    return _CacheKey(
        preset_id=preset_id,
        provider_id=provider_id or "",
        base_url=(base_url or "").strip().rstrip("/"),
        key_digest=hashlib.sha256(key.encode()).hexdigest(),
    )


def _read_cache(key: _CacheKey, now: float | None = None) -> tuple[float, dict] | None:
    now = time.time() if now is None else now
    cached = _CACHE.get(key)
    if cached is None:
        return None
    if now - cached[0] > QUOTA_CACHE_MAX_AGE_SECS:
        _CACHE.pop(key, None)
        return None
    return cached


def _write_cache(key: _CacheKey, quota: dict) -> None:
    now = time.time()
    for stale in [item for item, (at, _) in _CACHE.items() if now - at > QUOTA_CACHE_MAX_AGE_SECS]:
        _CACHE.pop(stale, None)
    _CACHE[key] = (now, quota)


def _read_negative(key: _CacheKey, now: float | None = None) -> QuotaError | None:
    now = time.time() if now is None else now
    cached = _NEGATIVE_CACHE.get(key)
    if cached is None:
        return None
    if now - cached[0] >= QUOTA_NEGATIVE_TTL_SECONDS:
        _NEGATIVE_CACHE.pop(key, None)
        return None
    return cached[1]


def _write_negative(key: _CacheKey, error: QuotaError) -> None:
    now = time.time()
    for stale in [
        item for item, (at, _) in _NEGATIVE_CACHE.items() if now - at >= QUOTA_NEGATIVE_TTL_SECONDS
    ]:
        _NEGATIVE_CACHE.pop(stale, None)
    _NEGATIVE_CACHE[key] = (now, error)


def clear_cache(provider_id: str | None = None) -> None:
    """Drop cached snapshots (and failures) for one provider or all providers."""
    if provider_id is None:
        _CACHE.clear()
        _NEGATIVE_CACHE.clear()
        return
    for store in (_CACHE, _NEGATIVE_CACHE):
        for key in [item for item in store if item.provider_id == provider_id]:
            store.pop(key, None)


def _number(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        return number if math.isfinite(number) else None
    if isinstance(value, str) and value.strip():
        try:
            number = float(value)
        except ValueError:
            return None
        return number if math.isfinite(number) else None
    return None


def _reset_seconds(value) -> int:
    """Convert an ISO-8601 string or epoch (seconds/millis) to Unix seconds."""
    if value is None or isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
        if not math.isfinite(number):
            return 0
        number = max(0.0, number)
        return int(number / 1000) if number > 1e12 else int(number)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return 0
        try:
            raw = float(text)
        except (ValueError, OverflowError):
            raw = None
        if raw is not None:
            if not math.isfinite(raw):
                return 0
            raw = max(0.0, raw)
            return int(raw / 1000) if raw > 1e12 else int(raw)
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except (ValueError, OverflowError):
            return 0
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        try:
            seconds = int(parsed.timestamp())
        except (ValueError, OverflowError, OSError):
            return 0
        return max(0, seconds)
    return 0


def _captured_at(now: float) -> str:
    return datetime.fromtimestamp(now, UTC).isoformat()


def _clamp_percent(value) -> float:
    number = _number(value)
    if number is None:
        return 0.0
    return max(0.0, min(100.0, number))


def usage_url(base_url: str) -> str:
    """Derive ``/usage`` from an OpenAI/Anthropic/Gemini-style base URL."""
    root = (base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/responses", "/messages", "/models"):
        if root.endswith(suffix):
            root = root[: -len(suffix)]
            break
    return root + "/usage"


def openrouter_urls(base_url: str) -> tuple[str, str]:
    """Return the key and credits endpoints for an OpenRouter base URL."""
    root = (base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/responses", "/messages", "/models"):
        if root.endswith(suffix):
            root = root[: -len(suffix)]
            break
    if not root:
        root = "https://openrouter.ai/api/v1"
    return root + "/key", root + "/credits"


async def _get_json(client, url: str, key: str) -> dict:
    try:
        response = await client.get(
            url,
            headers={
                "Authorization": f"Bearer {key}",
                "Accept": "application/json",
                "User-Agent": "MIX-agent",
            },
        )
    except Exception as exc:  # noqa: BLE001 - DNS/TLS/transport failures all mean "unavailable"
        raise QuotaError("quota_failed", f"usage request failed: {type(exc).__name__}") from exc
    if response.status_code in {401, 403}:
        raise QuotaError("quota_auth_failed", f"usage endpoint returned {response.status_code}")
    if response.status_code == 429:
        raise QuotaError("quota_rate_limited", "usage endpoint rate limited the request")
    if not response.is_success:
        raise QuotaError("quota_failed", f"usage endpoint returned {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise QuotaError("quota_failed", "usage endpoint returned invalid JSON") from exc
    if not isinstance(payload, dict):
        raise QuotaError("quota_failed", "usage endpoint returned an unexpected payload")
    return payload


def normalize_opencode(payload: dict, preset_id: str, captured_at: float | None = None) -> dict:
    """Normalize the OpenCode Go/Zen ``{usage: {period: {percent, resetsAt}}}`` payload."""
    now = time.time() if captured_at is None else captured_at
    usage = payload.get("usage") if isinstance(payload, dict) else None
    usage = usage if isinstance(usage, dict) else {}
    windows = []
    limited = False
    for period, window_id, minutes, seconds in _OPENCODE_WINDOWS:
        item = usage.get(period)
        if not isinstance(item, dict):
            continue
        percent = _number(item.get("percent"))
        if percent is None:
            continue
        used = max(0.0, min(100.0, percent))
        status = str(item.get("status") or "").strip().lower()
        if used >= 100.0 or status in _LIMITED_STATUSES:
            limited = True
        windows.append(
            {
                "id": window_id,
                "used_percent": used,
                "window_minutes": minutes,
                "window_seconds": seconds,
                "resets_at": _reset_seconds(item.get("resetsAt")),
            }
        )
    if not windows:
        raise QuotaError("quota_failed", "usage response did not contain quota windows")
    return {
        "plan_type": PRESET_NAMES.get(preset_id, ""),
        "captured_at": _captured_at(now),
        "windows": windows,
        "credits": None,
        "limit_reached": limited,
    }


def _capped_percent(used: float, limit: float) -> float:
    if limit <= 0:
        return 100.0 if used > 0 else 0.0
    return min(100.0, used / limit * 100.0)


def normalize_openrouter(
    key_payload: dict,
    credits_payload: dict | None = None,
    captured_at: float | None = None,
) -> dict:
    """Normalize OpenRouter's ``/key`` and ``/credits`` payloads into windows."""
    now = time.time() if captured_at is None else captured_at
    raw_data = key_payload.get("data")
    data: dict = raw_data if isinstance(raw_data, dict) else {}
    limit = _number(data.get("limit"))
    limit_remaining = _number(data.get("limit_remaining"))
    limit_reset = str(data.get("limit_reset") or "").strip().lower()
    windows = []
    for window_id, usage_key, minutes, seconds in _OPENROUTER_WINDOWS:
        used = _number(data.get(usage_key))
        if used is None:
            continue
        has_cap = limit is not None and limit_reset == window_id
        percent = _capped_percent(used, limit) if has_cap and limit is not None else 0.0
        windows.append(
            {
                "id": window_id,
                "used_percent": max(0.0, min(100.0, percent)),
                "window_minutes": minutes,
                "window_seconds": seconds,
                "resets_at": 0,
                "used_amount": round(used, 6),
                "limit_amount": round(limit, 6) if has_cap and limit is not None else None,
                "currency": "USD",
            }
        )
    if limit is not None and limit_reset not in {item[0] for item in _OPENROUTER_WINDOWS}:
        used = _number(data.get("usage")) or 0.0
        percent = _capped_percent(used, limit)
        windows.append(
            {
                "id": "key",
                "used_percent": max(0.0, min(100.0, percent)),
                "window_minutes": 0,
                "window_seconds": 0,
                "resets_at": 0,
                "used_amount": round(used, 6),
                "limit_amount": round(limit, 6),
                "currency": "USD",
            }
        )
    credits = None
    credit_data = credits_payload.get("data") if isinstance(credits_payload, dict) else None
    if isinstance(credit_data, dict):
        total = _number(credit_data.get("total_credits"))
        used = _number(credit_data.get("total_usage"))
        if total is not None and used is not None:
            credits = {
                "has_credits": total > 0,
                "unlimited": False,
                "balance": f"{max(0.0, total - used):.2f}",
            }
    if credits is None and limit_remaining is not None:
        credits = {
            "has_credits": True,
            "unlimited": False,
            "balance": f"{max(0.0, limit_remaining):.2f}",
        }
    return {
        "plan_type": PRESET_NAMES["openrouter"],
        "captured_at": _captured_at(now),
        "windows": windows,
        "credits": credits,
        "limit_reached": limit_remaining is not None and limit_remaining <= 0,
    }


async def _fetch_opencode(preset_id: str, base_url: str, key: str, allow_private: bool) -> dict:
    url = usage_url(base_url)
    async with provider_http_client(allow_private, timeout=20, follow_redirects=False) as client:
        payload = await _get_json(client, url, key)
    return normalize_opencode(payload, preset_id)


async def _fetch_openrouter(base_url: str, key: str, allow_private: bool) -> dict:
    key_url, credits_url = openrouter_urls(base_url)
    async with provider_http_client(allow_private, timeout=20, follow_redirects=False) as client:
        key_payload = await _get_json(client, key_url, key)
        try:
            credits_payload = await _get_json(client, credits_url, key)
        except QuotaError:
            # The key endpoint is the authoritative quota source; a failing
            # credits endpoint must not hide the usage windows it returned.
            credits_payload = None
    return normalize_openrouter(key_payload, credits_payload)


async def adapter_quota(adapter, force: bool = False) -> dict | None:
    """Dispatch an Adapter to its OAuth quota or key-based quota fetcher."""
    chatgpt = getattr(adapter, "chatgpt", None)
    if chatgpt is not None:
        return await chatgpt.quota(force=force)
    preset_id = adapter.preset.get("id")
    if preset_id not in KEY_PRESETS:
        return None
    return await fetch_key_quota(
        preset_id,
        adapter.provider.get("id"),
        adapter.url,
        adapter.key,
        adapter.allow_private,
        force=force,
    )


async def fetch_key_quota(
    preset_id: str,
    provider_id: str | None,
    base_url: str,
    key: str | None,
    allow_private: bool = False,
    force: bool = False,
) -> dict:
    """Return a cached or freshly fetched quota snapshot for an API-key preset."""
    if preset_id not in KEY_PRESETS:
        raise QuotaError("quota_unavailable", f"{preset_id} has no key-based quota endpoint")
    if not key:
        raise QuotaError("quota_unavailable", "an API key is required to read usage")
    cache_key = _cache_key(preset_id, provider_id, base_url, key)
    now = time.time()
    cached = _read_cache(cache_key, now)
    if cached is not None and not force and now - cached[0] < QUOTA_CACHE_TTL_SECONDS:
        return cached[1]

    def fallback(error: QuotaError) -> dict:
        # Keep the last good snapshot for transient failures, but an auth
        # failure must surface so the UI can ask for a new key.
        if cached is not None and error.code not in {"quota_auth_failed", "quota_unavailable"}:
            return cached[1]
        raise error

    if not force:
        negative = _read_negative(cache_key, now)
        if negative is not None:
            return fallback(negative)

    try:
        if preset_id in {"opencode-go", "opencode-zen"}:
            quota = await _fetch_opencode(preset_id, base_url, key, allow_private)
        else:
            quota = await _fetch_openrouter(base_url, key, allow_private)
    except QuotaError as exc:
        if exc.code in _NEGATIVE_CACHE_CODES:
            _write_negative(cache_key, exc)
        return fallback(exc)
    _NEGATIVE_CACHE.pop(cache_key, None)
    _write_cache(cache_key, quota)
    return quota
