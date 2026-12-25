from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends
from mix_agent.api.common import (
    context,
)
from mix_agent.api.schemas import (
    StatisticsView,
    UsageView,
)
from mix_agent.api.usage_report import build_usage_report
from mix_agent.db.models import (
    AutoReliabilityEvent,
    Model,
    PerformanceEvent,
)
from sqlalchemy import Float, case, cast, func, select

router = APIRouter(prefix="/api/v1")


@router.get("/settings/statistics", response_model=StatisticsView)
def settings_statistics(ctx=Depends(context)):
    """Return privacy-minimal, local reliability statistics for the account.

    Aggregation happens in SQL so a busy account never loads a month of raw
    event rows into memory just to render a summary.
    """
    db, s = ctx
    since = datetime.now(UTC) - timedelta(days=30)
    models = {row.id: row.data for row in db.scalars(select(Model).where(Model.owner_id == s.owner_id))}

    def positive_sum(expression):
        value = cast(expression, Float)
        return func.coalesce(func.sum(case((value > 0, value), else_=0)), 0), func.coalesce(
            func.sum(case((value > 0, 1), else_=0)), 0
        )

    auto_model = AutoReliabilityEvent.data["model_id"].astext
    auto_provider = AutoReliabilityEvent.data["provider_id"].astext
    auto_scope = func.coalesce(AutoReliabilityEvent.data["scope"].astext, "chat")
    auto_outcome = AutoReliabilityEvent.data["outcome"].astext
    first_sum, first_count = positive_sum(AutoReliabilityEvent.data["first_output_ms"].astext)
    completion_sum, completion_count = positive_sum(AutoReliabilityEvent.data["completion_ms"].astext)
    auto_rows = db.execute(
        select(
            func.coalesce(auto_model, "unknown"),
            func.coalesce(auto_provider, "unknown"),
            auto_scope,
            func.count(),
            func.coalesce(func.sum(case((auto_outcome == "success", 1), else_=0)), 0),
            first_sum,
            first_count,
            completion_sum,
            completion_count,
        )
        .where(AutoReliabilityEvent.owner_id == s.owner_id, AutoReliabilityEvent.created_at >= since)
        .group_by(auto_model, auto_provider, auto_scope)
    ).all()
    auto_classification = func.coalesce(AutoReliabilityEvent.data["classification"].astext, "other")
    class_rows = db.execute(
        select(
            func.coalesce(auto_model, "unknown"),
            func.coalesce(auto_provider, "unknown"),
            auto_scope,
            auto_classification,
            func.count(),
        )
        .where(
            AutoReliabilityEvent.owner_id == s.owner_id,
            AutoReliabilityEvent.created_at >= since,
            func.coalesce(auto_outcome, "") != "success",
        )
        .group_by(auto_model, auto_provider, auto_scope, auto_classification)
    ).all()
    perf_model = PerformanceEvent.data["model_id"].astext
    perf_provider = PerformanceEvent.data["provider_id"].astext
    perf_scope = func.coalesce(PerformanceEvent.data["mode"].astext, "chat")
    tps_sum, tps_count = positive_sum(PerformanceEvent.data["tokens_per_second"].astext)
    perf_rows = db.execute(
        select(
            func.coalesce(perf_model, "unknown"),
            func.coalesce(perf_provider, "unknown"),
            perf_scope,
            func.count(),
            tps_sum,
            tps_count,
        )
        .where(PerformanceEvent.owner_id == s.owner_id, PerformanceEvent.created_at >= since)
        .group_by(perf_model, perf_provider, perf_scope)
    ).all()

    groups = {}

    def group(model_id, provider_id, scope):
        key = f"{model_id}:{provider_id}:{scope}"
        item = groups.get(key)
        if item is None:
            item = groups[key] = {
                "key": key,
                "model_id": model_id,
                "provider_id": provider_id,
                "scope": scope,
                "model_name": models.get(model_id, {}).get("name")
                or models.get(model_id, {}).get("model_id")
                or model_id,
                "total": 0,
                "success": 0,
                "failure": 0,
                "failure_rate": 0,
                "first_output_ms": None,
                "completion_ms": None,
                "tokens_per_second": None,
                "tps_count": 0,
                "classifications": {},
                "_first_sum": 0.0,
                "_first_count": 0,
                "_completion_sum": 0.0,
                "_completion_count": 0,
                "_tps_sum": 0.0,
                "_tps_count": 0,
            }
        return item

    class_totals = {}
    for model_id, provider_id, scope, classification, count in class_rows:
        item = group(model_id, provider_id, scope)
        item["classifications"][classification] = item["classifications"].get(classification, 0) + count
        class_totals[classification] = class_totals.get(classification, 0) + count
    for (
        model_id,
        provider_id,
        scope,
        count,
        success,
        first_sum,
        first_count,
        completion_sum,
        completion_count,
    ) in auto_rows:
        item = group(model_id, provider_id, scope)
        item["total"] += count
        item["success"] += int(success or 0)
        item["failure"] += count - int(success or 0)
        item["_first_sum"] += float(first_sum or 0)
        item["_first_count"] += int(first_count or 0)
        item["_completion_sum"] += float(completion_sum or 0)
        item["_completion_count"] += int(completion_count or 0)
    total_tps_sum = total_tps_count = 0
    for model_id, provider_id, scope, _count, tps_sum, tps_count in perf_rows:
        item = group(model_id, provider_id, scope)
        item["_tps_sum"] += float(tps_sum or 0)
        item["_tps_count"] += int(tps_count or 0)
        total_tps_sum += float(tps_sum or 0)
        total_tps_count += int(tps_count or 0)
    for item in groups.values():
        item["failure_rate"] = round(item["failure"] / item["total"] * 100, 1) if item["total"] else 0
        first_values = item.pop("_first_sum")
        completion_values = item.pop("_completion_sum")
        first_count = item.pop("_first_count")
        completion_count = item.pop("_completion_count")
        item["first_output_ms"] = round(first_values / first_count) if first_count else None
        item["completion_ms"] = round(completion_values / completion_count) if completion_count else None
        item["tps_count"] = item.pop("_tps_count")
        item["tokens_per_second"] = (
            round(item.pop("_tps_sum") / item["tps_count"], 1) if item["tps_count"] else None
        )
    total = {
        "key": "all",
        "model_name": "全体",
        "total": sum(x["total"] for x in groups.values()),
        "success": sum(x["success"] for x in groups.values()),
        "failure": sum(x["failure"] for x in groups.values()),
        "first_output_ms": None,
        "completion_ms": None,
        "tps_count": total_tps_count,
        "tokens_per_second": round(total_tps_sum / total_tps_count, 1) if total_tps_count else None,
        "classifications": class_totals,
    }
    total["failure_rate"] = round(total["failure"] / total["total"] * 100, 1) if total["total"] else 0
    return {
        "retention_days": 30,
        "total": total,
        "groups": sorted(groups.values(), key=lambda x: (-x["total"], x["model_name"])),
    }


@router.get("/settings/usage", response_model=UsageView)
def settings_usage(days: int = 30, ctx=Depends(context)):
    """Return per-model token usage, prompt-cache share and estimated cost.

    Only token counts and resolved prices are aggregated; prompt and completion
    text are never stored.  Rows whose price is unknown stay in the token totals
    and are reported separately so the cost figure is never silently inflated.
    Aggregation lives in :mod:`mix_agent.api.usage_report` so this router stays
    a thin HTTP surface.
    """
    db, s = ctx
    return build_usage_report(db, s.owner_id, days)
