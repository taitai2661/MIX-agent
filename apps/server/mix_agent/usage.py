"""Privacy-minimal per-call token usage recording for cost reporting.

Only token counts, model identity, and resolved prices are stored.  Prompt and
completion text never reach this module.
"""

from __future__ import annotations

import math
from datetime import timedelta

from sqlalchemy import delete

from mix_agent import pricing
from mix_agent.db.models import ModelUsageEvent, Provider, now

RETENTION = timedelta(days=90)

_INPUT_KEYS = ("input_tokens", "prompt_tokens", "promptTokenCount", "prompt_token_count")
_OUTPUT_KEYS = ("output_tokens", "completion_tokens", "candidatesTokenCount", "candidates_token_count")
_TOTAL_KEYS = ("total_tokens", "totalTokenCount", "total_token_count")
_CACHE_READ_KEYS = (
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cachedContentTokenCount",
    "cached_content_token_count",
    "cached_tokens",
)
_CACHE_WRITE_KEYS = (
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_write_tokens",
)
# Anthropic reports cache reads/writes *beside* `input_tokens`, which then
# covers only the uncached remainder. OpenAI (`prompt_tokens`) and Gemini
# (`promptTokenCount`) report a prompt total that already includes the cached
# part, so subtracting cached tokens again would understate the bill.
_EXCLUSIVE_CACHE_KEYS = (
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "cacheReadInputTokens",
    "cacheCreationInputTokens",
)


def _number(value):
    """Coerce one provider-reported count, or return ``None`` when unusable.

    Gateways sometimes hand back ``12.0`` or ``"12"`` for a token count; those
    are real numbers and dropping them silently reported every cache hit as
    zero. Anything else (booleans, negatives, fractions, prose) stays unusable.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        if math.isfinite(value) and value >= 0 and float(value).is_integer():
            return int(value)
        return None
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return int(text)
    return None


def _count(source, keys):
    if not isinstance(source, dict):
        return None
    for key in keys:
        value = _number(source.get(key))
        if value is not None:
            return value
    return None


def token_usage(usage):
    """Normalize the common provider usage shapes, or return ``None``.

    The returned mapping always carries the cache split (``cached_tokens`` /
    ``cache_write_tokens``) plus ``uncached_input_tokens``, so a caller never
    has to know whether the provider counts cached tokens inside its input
    total.
    """
    if not isinstance(usage, dict) or not usage:
        return None
    input_tokens = _count(usage, _INPUT_KEYS)
    output_tokens = _count(usage, _OUTPUT_KEYS)
    total_tokens = _count(usage, _TOTAL_KEYS)
    if input_tokens is None and output_tokens is None and total_tokens is None:
        return None
    cached_tokens = _count(usage, _CACHE_READ_KEYS)
    if cached_tokens is None:
        cached_tokens = _count(usage.get("prompt_tokens_details"), ("cached_tokens",))
    if cached_tokens is None:
        # OpenAI Responses / ChatGPT (Codex) report the cache split here.
        cached_tokens = _count(usage.get("input_tokens_details"), ("cached_tokens",))
    cache_write_tokens = _count(usage, _CACHE_WRITE_KEYS) or 0
    reasoning_tokens = _count(usage, ("reasoning_tokens", "thoughts_token_count"))
    if reasoning_tokens is None:
        reasoning_tokens = _count(usage.get("completion_tokens_details"), ("reasoning_tokens",))
    if reasoning_tokens is None:
        reasoning_tokens = _count(usage.get("output_tokens_details"), ("reasoning_tokens",))
    input_tokens = input_tokens or 0
    output_tokens = output_tokens or 0
    cached_tokens = cached_tokens or 0
    reasoning_tokens = reasoning_tokens or 0
    input_includes_cached = not any(key in usage for key in _EXCLUSIVE_CACHE_KEYS)
    uncached_input_tokens = max(0, input_tokens - cached_tokens) if input_includes_cached else input_tokens
    if total_tokens is None:
        total_tokens = input_tokens + output_tokens
        if not input_includes_cached:
            total_tokens += cached_tokens + cache_write_tokens
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cached_tokens": cached_tokens,
        "cache_write_tokens": cache_write_tokens,
        "reasoning_tokens": reasoning_tokens,
        "total_tokens": total_tokens,
        "uncached_input_tokens": uncached_input_tokens,
        "input_includes_cached": input_includes_cached,
    }


def _blank_tokens(input_tokens: int) -> dict:
    return {
        "input_tokens": input_tokens,
        "output_tokens": 0,
        "cached_tokens": 0,
        "cache_write_tokens": 0,
        "reasoning_tokens": 0,
        "total_tokens": input_tokens,
        "uncached_input_tokens": input_tokens,
        "input_includes_cached": True,
    }


def record(
    db,
    owner_id,
    model_data,
    provider_id,
    mode,
    usage,
    *,
    run_id=None,
    input_estimate=None,
    model_record_id=None,
):
    """Store one model call's usage with its resolved price snapshot.

    Falls back to the locally estimated input token count only when the provider
    omitted usage entirely, and marks that row so the dashboard can separate
    measured from estimated usage.
    """
    current = now()
    db.execute(
        delete(ModelUsageEvent).where(
            ModelUsageEvent.owner_id == owner_id,
            ModelUsageEvent.created_at < current - RETENTION,
        )
    )
    tokens = token_usage(usage)
    source = "provider"
    estimate = (
        int(input_estimate)
        if isinstance(input_estimate, int)
        and not isinstance(input_estimate, bool)
        and input_estimate
        and input_estimate > 0
        else None
    )
    if isinstance(input_estimate, str) and input_estimate.isdigit():
        estimate = int(input_estimate)
    if tokens is None or (not tokens["input_tokens"] and not tokens["output_tokens"]):
        if estimate:
            tokens = _blank_tokens(estimate)
            source = "estimated"
        else:
            return None
    prices, price_source = pricing.resolve(model_data or {})
    # A ChatGPT subscription turn has no per-token price. Recording zero keeps
    # the cost dashboard honest while token counts stay useful for context and
    # trend reporting.
    provider_row = db.get(Provider, provider_id) if provider_id else None
    if provider_row is not None and provider_row.data.get("billing_mode") == "subscription":
        prices, price_source = (
            {"input": 0.0, "output": 0.0, "cache_read": 0.0, "cache_write": 0.0},
            "subscription",
        )
    data = {
        "model_id": (model_data or {}).get("model_id"),
        "model_record_id": model_record_id,
        "provider_id": provider_id,
        "mode": mode,
        "input_tokens": tokens["input_tokens"],
        "output_tokens": tokens["output_tokens"],
        "cached_tokens": tokens["cached_tokens"],
        "cache_write_tokens": tokens["cache_write_tokens"],
        "uncached_input_tokens": tokens["uncached_input_tokens"],
        "input_includes_cached": tokens["input_includes_cached"],
        "reasoning_tokens": tokens["reasoning_tokens"],
        "total_tokens": tokens["total_tokens"],
        "input_source": source,
        "pricing": prices,
        "pricing_source": price_source,
        "cost_usd": pricing.estimate(
            prices,
            tokens["input_tokens"],
            tokens["output_tokens"],
            tokens["cached_tokens"],
            cache_write_tokens=tokens["cache_write_tokens"],
            input_includes_cached=tokens["input_includes_cached"],
        ),
        "run_id": run_id,
    }
    # Keep the pre-send estimate alongside provider numbers so the dashboard
    # can show estimation drift (estimated vs actual input tokens).
    if estimate:
        data["estimated_input_tokens"] = estimate
        if source == "provider" and tokens["input_tokens"]:
            data["estimate_drift"] = tokens["input_tokens"] - estimate
    event = ModelUsageEvent(owner_id=owner_id, data=data, created_at=current)
    db.add(event)
    return event
