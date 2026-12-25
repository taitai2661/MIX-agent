"""Usage aggregation for the settings dashboard.

Extracted from ``routes_statistics`` so the router stays a thin HTTP surface
and the (growing) cache-aware aggregation has room to breathe.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from mix_agent.db.models import Model, ModelUsageEvent, Provider
from sqlalchemy import Float, and_, case, cast, func, select


def hit_ratio(cached: int, uncached: int) -> float | None:
    """Share of prompt tokens served from the provider's prompt cache."""
    denominator = cached + uncached
    if denominator <= 0:
        return None
    return round(cached / denominator, 4)


def build_usage_report(db, owner_id: str, days: int) -> dict:
    """Return per-model / per-provider / per-day token usage and estimated cost.

    Only token counts and resolved prices are aggregated; prompt and completion
    text are never stored.  Rows whose price is unknown stay in the token totals
    and are reported separately so the cost figure is never silently inflated.
    """
    from mix_agent.usage import RETENTION

    # FastAPI already coerced and validated the query parameter.
    days = max(1, min(RETENTION.days, days))
    since = datetime.now(UTC) - timedelta(days=days)
    models = {row.id: row.data for row in db.scalars(select(Model).where(Model.owner_id == owner_id))}
    providers = {
        row.id: row.data for row in db.scalars(select(Provider).where(Provider.owner_id == owner_id))
    }

    def token_sum(key):
        return func.coalesce(func.sum(cast(ModelUsageEvent.data[key].astext, Float)), 0)

    requests = func.count()
    input_sum, output_sum = token_sum("input_tokens"), token_sum("output_tokens")
    cached_sum, total_sum = token_sum("cached_tokens"), token_sum("total_tokens")
    cache_write_sum, uncached_sum = token_sum("cache_write_tokens"), token_sum("uncached_input_tokens")
    cost = ModelUsageEvent.data["cost_usd"].astext
    cost_sum = func.coalesce(func.sum(cast(cost, Float)), 0)
    priced = func.count(cast(cost, Float))
    estimated = func.coalesce(
        func.sum(case((ModelUsageEvent.data["input_source"].astext == "estimated", 1), else_=0)), 0
    )
    model_id = ModelUsageEvent.data["model_id"].astext
    provider_id = ModelUsageEvent.data["provider_id"].astext
    mode = func.coalesce(ModelUsageEvent.data["mode"].astext, "chat")
    source = func.coalesce(ModelUsageEvent.data["pricing_source"].astext, "unknown")
    # Count per source instead of collapsing each group with max(): a group can
    # contain both subscription and metered/unpriced calls when a provider's
    # preset or pricing changed during the reporting window.
    subscription_count = func.coalesce(func.sum(case((source == "subscription", 1), else_=0)), 0)
    manual_count = func.coalesce(func.sum(case((source == "manual", 1), else_=0)), 0)
    known_source_count = func.coalesce(
        func.sum(case((and_(source != "unknown", source != "subscription"), 1), else_=0)),
        0,
    )

    scope = (ModelUsageEvent.owner_id == owner_id, ModelUsageEvent.created_at >= since)
    group_rows = db.execute(
        select(
            model_id,
            provider_id,
            mode,
            requests,
            input_sum,
            output_sum,
            cached_sum,
            total_sum,
            cache_write_sum,
            uncached_sum,
            cost_sum,
            priced,
            estimated,
            manual_count,
            known_source_count,
            subscription_count,
        )
        .where(*scope)
        .group_by(model_id, provider_id, mode)
    ).all()
    provider_rows = db.execute(
        select(
            provider_id,
            requests,
            input_sum,
            output_sum,
            cached_sum,
            total_sum,
            cache_write_sum,
            uncached_sum,
            cost_sum,
            priced,
            subscription_count,
        )
        .where(*scope)
        .group_by(provider_id)
    ).all()
    day_rows = db.execute(
        select(
            func.date(ModelUsageEvent.created_at),
            requests,
            input_sum,
            output_sum,
            cached_sum,
            total_sum,
            cache_write_sum,
            uncached_sum,
            cost_sum,
            priced,
        )
        .where(*scope)
        .group_by(func.date(ModelUsageEvent.created_at))
        .order_by(func.date(ModelUsageEvent.created_at))
    ).all()

    totals = {
        "requests": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cached_tokens": 0,
        "cache_write_tokens": 0,
        "uncached_input_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "priced_requests": 0,
        "unpriced_requests": 0,
        "estimated_requests": 0,
        "subscription_requests": 0,
        "cache_hit_ratio": None,
    }
    groups = []
    for (
        model_key,
        provider_key,
        mode_key,
        count,
        input_count,
        output_count,
        cached_count,
        total_count,
        cache_write_count,
        uncached_count,
        cost_value,
        priced_count,
        estimated_count,
        manual_events,
        known_source_events,
        subscription_events,
    ) in group_rows:
        model_key, provider_key = model_key or "unknown", provider_key or "unknown"
        request_count = int(count)
        priced_requests = int(priced_count)
        subscription_events = int(subscription_events)
        cached_value, uncached_value = int(cached_count), int(uncached_count)
        # A row is only "subscription" when all of its calls are unmetered; a
        # mixed group stays metered so its cost/unpriced status is not hidden.
        subscription = subscription_events == request_count
        if subscription:
            source_name = "subscription"
        elif int(manual_events):
            source_name = "manual"
        elif int(known_source_events):
            source_name = "models_dev"
        else:
            source_name = "unknown"
        groups.append(
            {
                "key": f"{model_key}:{provider_key}:{mode_key}",
                "model_id": model_key,
                "provider_id": provider_key,
                "mode": mode_key,
                "model_name": models.get(model_key, {}).get("name")
                or models.get(model_key, {}).get("model_id")
                or model_key,
                "provider_name": providers.get(provider_key, {}).get("name"),
                "requests": request_count,
                "input_tokens": int(input_count),
                "output_tokens": int(output_count),
                "cached_tokens": cached_value,
                "cache_write_tokens": int(cache_write_count),
                "uncached_input_tokens": uncached_value,
                "cache_hit_ratio": hit_ratio(cached_value, uncached_value),
                "total_tokens": int(total_count),
                "cost_usd": round(float(cost_value), 6) if priced_requests else None,
                "pricing_source": source_name,
                "unpriced": priced_requests < request_count,
                "subscription": subscription,
            }
        )
        totals["requests"] += request_count
        totals["input_tokens"] += int(input_count)
        totals["output_tokens"] += int(output_count)
        totals["cached_tokens"] += cached_value
        totals["cache_write_tokens"] += int(cache_write_count)
        totals["uncached_input_tokens"] += uncached_value
        totals["total_tokens"] += int(total_count)
        totals["cost_usd"] += float(cost_value)
        totals["priced_requests"] += priced_requests
        totals["estimated_requests"] += int(estimated_count)
        totals["subscription_requests"] += subscription_events
    totals["unpriced_requests"] = totals["requests"] - totals["priced_requests"]
    totals["cost_usd"] = round(totals["cost_usd"], 6) if totals["priced_requests"] else None
    totals["cache_hit_ratio"] = hit_ratio(totals["cached_tokens"], totals["uncached_input_tokens"])
    provider_view = []
    for (
        provider_key,
        count,
        input_count,
        output_count,
        cached_count,
        total_count,
        cache_write_count,
        uncached_count,
        cost_value,
        priced_count,
        subscription_events,
    ) in provider_rows:
        provider_key = provider_key or "unknown"
        request_count = int(count)
        priced_requests = int(priced_count)
        cached_value, uncached_value = int(cached_count), int(uncached_count)
        provider_view.append(
            {
                "provider_id": provider_key,
                "provider_name": providers.get(provider_key, {}).get("name"),
                "requests": request_count,
                "input_tokens": int(input_count),
                "output_tokens": int(output_count),
                "cached_tokens": cached_value,
                "cache_write_tokens": int(cache_write_count),
                "uncached_input_tokens": uncached_value,
                "cache_hit_ratio": hit_ratio(cached_value, uncached_value),
                "total_tokens": int(total_count),
                "cost_usd": round(float(cost_value), 6) if priced_requests else None,
                "unpriced": priced_requests < request_count,
                "subscription": int(subscription_events) == request_count,
            }
        )
    series = [
        {
            "date": day.isoformat() if hasattr(day, "isoformat") else str(day),
            "requests": int(count),
            "input_tokens": int(input_count),
            "output_tokens": int(output_count),
            "cached_tokens": int(cached_count),
            "cache_write_tokens": int(cache_write_count),
            "uncached_input_tokens": int(uncached_count),
            "cache_hit_ratio": hit_ratio(int(cached_count), int(uncached_count)),
            "total_tokens": int(total_count),
            "cost_usd": round(float(cost_value), 6) if priced_count else None,
        }
        for day, count, input_count, output_count, cached_count, total_count, cache_write_count, uncached_count, cost_value, priced_count in day_rows
    ]

    return {
        "retention_days": RETENTION.days,
        "total": totals,
        "days": series,
        "groups": sorted(groups, key=lambda x: (-x["total_tokens"], x["model_name"])),
        "providers": sorted(provider_view, key=lambda x: -x["total_tokens"]),
    }
