"""Provider model-catalogue synchronization.

Extracted from ``routes_providers`` so the HTTP module stays a thin surface.
Kept in ``api`` because it is only used by the provider routes and their tests.
"""

import logging
from datetime import UTC, datetime, timedelta

from mix_agent import config
from mix_agent.api.common import own
from mix_agent.auth.security import read_secret
from mix_agent.db.models import Model, Provider, Settings, now
from mix_agent.providers.adapters import Adapter
from mix_agent.providers.model_roles import is_auto_chat_eligible
from sqlalchemy import select

logger = logging.getLogger(__name__)


def _parse_timestamp(value) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _next_sync_at(status: str, attempt: int) -> str:
    """Timestamp of the next automatic fetch (periodic or exponential backoff)."""
    if status == "ok":
        delay = config.MODEL_SYNC_REFRESH_SECONDS
    else:
        delay = min(
            config.MODEL_SYNC_RETRY_BASE_SECONDS * (2 ** max(0, attempt)),
            config.MODEL_SYNC_RETRY_MAX_SECONDS,
        )
    return (now() + timedelta(seconds=delay)).isoformat()


def _record_sync(provider, result: dict) -> dict:
    """Store the outcome on the provider so background retries can pick it up."""
    previous = provider.data.get("model_sync") or {}
    attempt = 0 if result["status"] == "ok" else int(previous.get("attempt", 0)) + 1
    sync = {
        **result,
        "attempt": attempt,
        "synced_at": now().isoformat(),
        "next_sync_at": _next_sync_at(result["status"], attempt),
    }
    provider.data = {**provider.data, "model_sync": sync}
    return result


def _chatgpt_ready(provider) -> bool:
    """A ChatGPT row needs a completed device login before a fetch can succeed."""
    if provider.data.get("preset_id") != "chatgpt":
        return True
    status = provider.data.get("status")
    return status == "ready" or (status is None and bool(provider.data.get("auth")))


async def sync_due_providers(db, limit=None) -> int:
    """Refresh catalogues whose retry/refresh deadline is due.

    This is the background counterpart of the explicit ``sync-models`` action:
    a failed first fetch is retried with backoff and a successful one is
    refreshed periodically, so no manual "fetch models" step is required.
    """
    limit = config.MODEL_SYNC_BATCH if limit is None else limit
    if limit <= 0:
        return 0
    current = now()
    due = []
    for provider in db.scalars(select(Provider)):
        sync = provider.data.get("model_sync") or {}
        next_at = _parse_timestamp(sync.get("next_sync_at"))
        if next_at is not None and next_at > current:
            continue
        if not _chatgpt_ready(provider):
            continue
        due.append(provider)
        if len(due) >= limit:
            break
    refreshed = 0
    for provider in due:
        try:
            result = await sync_provider_models(db, provider.owner_id, provider)
            db.commit()
            if result["status"] == "ok":
                refreshed += 1
        except Exception:  # noqa: BLE001 - one provider must not abort the pass
            db.rollback()
            logger.exception("automatic model sync failed for provider %s", provider.id)
    return refreshed


async def sync_provider_models(db, owner_id, provider):
    """Fetch a provider catalog, preserve local model state, and seed Auto.

    The outcome (including the next automatic attempt) is recorded on the
    provider row, so a failed fetch is retried in the background instead of
    asking the user to press "fetch models" again. Models without a known
    context window stay out of Auto until metadata can be resolved.
    """
    try:
        adapter = Adapter(
            {**provider.data, "id": provider.id},
            read_secret(db, provider.data.get("secret_id")),
        )
        fetched = await adapter.list_models()
    except Exception as exc:  # noqa: BLE001 - Provider errors must not undo a saved connection.
        error = str(exc) if str(exc).startswith("missing_extra_config:") else type(exc).__name__
        return _record_sync(provider, {"status": "failed", "count": 0, "auto_count": 0, "error": error})
    if not fetched:
        # An empty catalogue almost always means a wrong version, URL or key.
        # Retry automatically instead of reporting a successful empty sync.
        return _record_sync(
            provider,
            {"status": "failed", "count": 0, "auto_count": 0, "error": "empty_catalog"},
        )

    existing = {
        m.data["model_id"]: m
        for m in db.scalars(select(Model).where(Model.owner_id == owner_id))
        if m.data["provider_id"] == provider.id
    }
    settings = own(db, Settings, "settings", owner_id)
    auto_ids = list(dict.fromkeys(settings.data.get("auto_model_ids", [])))
    auto_id_set = set(auto_ids)
    added_to_auto = 0
    for item in fetched:
        model = existing.get(item["model_id"])
        data = {**item, "provider_id": provider.id, "fetched_at": now().isoformat()}
        if model:
            data["overrides"] = model.data.get("overrides", {})
            # Manual context limits are deliberate safety limits. Preserve
            # them independently from API data so refreshes cannot erase them.
            manual_context = model.data.get("context_window_override")
            if manual_context is None and model.data.get("context_source") == "manual":
                manual_context = model.data.get("context_window")
            data["context_window_override"] = manual_context
            data["metadata_overrides"] = model.data.get("metadata_overrides", {})
            if "tool_probe" in model.data:
                data["tool_probe"] = model.data["tool_probe"]
        if data.get("context_window"):
            data["provider_context_window"] = data["context_window"]
            data["provider_context_source"] = data.get("context_source")
        if data.get("context_window_override"):
            data["context_window"] = data["context_window_override"]
            data["context_source"] = "manual"
            data["context_confidence"] = "runtime"
            data.setdefault("metadata", {})["context_window"] = {
                "value": data["context_window_override"],
                "source": "manual",
                "confidence": "runtime",
                "resolved_at": now().isoformat(),
            }
        if model:
            model.data = data
        else:
            model = Model(owner_id=owner_id, data=data)
            db.add(model)
            db.flush()
        if (
            data.get("context_window")
            and is_auto_chat_eligible(data, provider.data.get("kind"))
            and model.id not in auto_id_set
        ):
            auto_ids.append(model.id)
            auto_id_set.add(model.id)
            added_to_auto += 1

    # ``existing`` contains every previously synced model for this provider and
    # now points at its refreshed data. New special-purpose models were never
    # added above, so only retained IDs need cleanup here.
    provider_models_by_id = {model.id: model for model in existing.values()}
    auto_ids = [
        model_id
        for model_id in auto_ids
        if model_id not in provider_models_by_id
        or is_auto_chat_eligible(provider_models_by_id[model_id].data, provider.data.get("kind"))
    ]

    settings.data = {
        **settings.data,
        "auto_model_ids": auto_ids,
        "default_model_id": settings.data.get("default_model_id") or ("auto" if auto_ids else ""),
    }
    return _record_sync(provider, {"status": "ok", "count": len(fetched), "auto_count": added_to_auto})
