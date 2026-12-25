"""Per-run token and prompt-cache usage.

The account-wide dashboard answers "how much did this cost", while this router
answers "did this run actually hit the prompt cache" — the question that decides
whether a cache regression is worth chasing.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from mix_agent.api.common import context, own
from mix_agent.api.schemas import RunUsageView
from mix_agent.api.usage_report import hit_ratio
from mix_agent.db.models import ModelUsageEvent, Run
from sqlalchemy import select

router = APIRouter(prefix="/api/v1")


def _int(data: dict, key: str) -> int:
    value = data.get(key)
    return int(value) if isinstance(value, int) and not isinstance(value, bool) else 0


@router.get("/runs/{key}/usage", response_model=RunUsageView)
def run_usage(key: str, ctx=Depends(context)):
    """Return every model call of one Run with its prompt-cache share."""
    db, s = ctx
    run = own(db, Run, key, s.owner_id)
    rows = db.scalars(
        select(ModelUsageEvent)
        .where(
            ModelUsageEvent.owner_id == s.owner_id,
            ModelUsageEvent.data["run_id"].astext == run.id,
        )
        .order_by(ModelUsageEvent.created_at)
    )
    steps = []
    totals = {
        "requests": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cached_tokens": 0,
        "cache_write_tokens": 0,
        "uncached_input_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "priced": 0,
    }
    for row in rows:
        data = row.data or {}
        cached = _int(data, "cached_tokens")
        uncached = _int(data, "uncached_input_tokens")
        cost = data.get("cost_usd")
        steps.append(
            {
                "model_id": data.get("model_id"),
                "mode": data.get("mode"),
                "input_tokens": _int(data, "input_tokens"),
                "output_tokens": _int(data, "output_tokens"),
                "cached_tokens": cached,
                "cache_write_tokens": _int(data, "cache_write_tokens"),
                "uncached_input_tokens": uncached,
                "cache_hit_ratio": hit_ratio(cached, uncached),
                "total_tokens": _int(data, "total_tokens"),
                "cost_usd": cost,
                "created_at": row.created_at.isoformat() if row.created_at else "",
            }
        )
        totals["requests"] += 1
        totals["input_tokens"] += _int(data, "input_tokens")
        totals["output_tokens"] += _int(data, "output_tokens")
        totals["cached_tokens"] += cached
        totals["cache_write_tokens"] += _int(data, "cache_write_tokens")
        totals["uncached_input_tokens"] += uncached
        totals["total_tokens"] += _int(data, "total_tokens")
        if isinstance(cost, (int, float)) and not isinstance(cost, bool):
            totals["cost_usd"] += float(cost)
            totals["priced"] += 1
    return {
        "run_id": run.id,
        "requests": totals["requests"],
        "input_tokens": totals["input_tokens"],
        "output_tokens": totals["output_tokens"],
        "cached_tokens": totals["cached_tokens"],
        "cache_write_tokens": totals["cache_write_tokens"],
        "uncached_input_tokens": totals["uncached_input_tokens"],
        "cache_hit_ratio": hit_ratio(totals["cached_tokens"], totals["uncached_input_tokens"]),
        "total_tokens": totals["total_tokens"],
        "cost_usd": round(totals["cost_usd"], 6) if totals["priced"] else None,
        "steps": steps,
    }
