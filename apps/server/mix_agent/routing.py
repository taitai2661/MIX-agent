"""Local, deterministic Auto model routing.  This module never contacts providers."""

import hashlib
import math
import random
import re
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import delete, select

from mix_agent.db.models import AutoDecision, Feedback, Model, Provider
from mix_agent.providers import capability_probe
from mix_agent.providers.model_quality import quality_prior, request_cost
from mix_agent.providers.model_roles import is_auto_chat_eligible
from mix_agent.reliability import _events, context_failure_ceiling, now, reliability, speed, usage_scope

POLICY_VERSION = 2

# One provider call is one routing decision.  The kind changes what "best"
# means (a summary must never be served by a frontier model just because it is
# stronger), but every kind still goes through the same hard filters.
REQUEST_KINDS = frozenset({"initial", "tool_continue", "retry", "summary", "verification"})

FEEDBACK_HALF_LIFE_DAYS = 60.0
FEEDBACK_MAX_AGE_DAYS = 180.0

# A live Run may switch mid-tool-loop, but not on noise.  The current model
# keeps the turn unless the challenger wins by this margin, or the current
# model is no longer a viable candidate (context / capability / cooldown).
SWITCH_MARGIN = 0.05
MAX_AUTO_SWITCHES_PER_RUN = 2

CODING = re.compile(
    r"```|\b(?:python|javascript|typescript|react|sql|docker|api|bug|code|コード|実装|修正)\b", re.IGNORECASE
)
REASONING = re.compile(
    r"\b(?:why|prove|derive|analy[sz]e|reason|比較|理由|証明|推論|考察|複雑)\b", re.IGNORECASE
)
TRANSLATION = re.compile(r"\b(?:translate|translation|英訳|和訳|翻訳)\b", re.IGNORECASE)
SUMMARIZE = re.compile(r"\b(?:summar(?:y|ize)|要約|まとめ)\b", re.IGNORECASE)
EXTRACTION = re.compile(r"\b(?:json|yaml|schema|extract|構造化|抽出|表形式)\b", re.IGNORECASE)
MATH = re.compile(
    r"\b(?:calculate|compute|equation|integral|derivative|math|数学|計算|解け)\b|[0-9]\s*[+\-*/^]\s*[0-9]",
    re.IGNORECASE,
)
JAPANESE = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")

# User-selectable tradeoffs.  ``quality_strength`` seeds the Beta prior from the
# static model tier, ``speed_scale`` multiplies learned timing signals,
# ``cost_weight`` scales the cheapness signal, and ``explore`` is the UCB
# exploration constant.  Unknown values fall back to ``balanced``.
PRIORITIES = {
    "balanced": {"quality_strength": 4.0, "speed_scale": 1.0, "cost_weight": 0.03, "explore": 0.35},
    "quality": {"quality_strength": 8.0, "speed_scale": 0.6, "cost_weight": 0.00, "explore": 0.35},
    "speed": {"quality_strength": 2.0, "speed_scale": 1.8, "cost_weight": 0.02, "explore": 0.30},
    "cost": {"quality_strength": 2.0, "speed_scale": 0.6, "cost_weight": 0.18, "explore": 0.30},
}

# Feedback recorded before richer profiles existed still applies through the
# hierarchy: exact route > coarse profile > legacy profile-only key.
LEVEL_WEIGHTS = {"exact": 1.0, "coarse": 0.5, "legacy": 0.25}


class RouteProfile:
    """A stable feature key plus its broader ancestors for evidence reuse."""

    __slots__ = ("coarse", "exact", "legacy")

    def __init__(self, exact, coarse, legacy):
        self.exact = exact
        self.coarse = coarse
        self.legacy = legacy

    @property
    def levels(self):
        levels = {}
        for weight, value in (
            (LEVEL_WEIGHTS["legacy"], self.legacy),
            (LEVEL_WEIGHTS["coarse"], self.coarse),
            (LEVEL_WEIGHTS["exact"], self.exact),
        ):
            if value:
                levels[value] = max(levels.get(value, 0.0), weight)
        return levels

    @property
    def accepted(self):
        return frozenset(self.levels)


def effective_capabilities(data):
    """Effective capabilities with manual overrides and confirmed probes.

    ``capability_probe`` owns the precedence (manual > provider > probe) so the
    same verdicts are used everywhere a model's support is checked.
    """
    return capability_probe.capabilities(data)


def _task_scores(content):
    """Score task intents instead of taking the first matching regex.

    A mixed request ("review this code, then summarise it") contains evidence
    for two tasks.  The previous first-match classifier made the remaining
    behaviour depend on regex order; a weighted score keeps the dominant intent
    explicit and lets the router see that other capabilities are also needed.
    """
    content = content or ""
    scores = {
        "coding": 0.0,
        "translation": 0.0,
        "summarize": 0.0,
        "extraction": 0.0,
        "math": 0.0,
        "reasoning": 0.0,
    }
    if "```" in content:
        scores["coding"] += 3.0
    if CODING.search(content):
        scores["coding"] += 1.0
    if TRANSLATION.search(content):
        scores["translation"] += 2.0
    if SUMMARIZE.search(content):
        scores["summarize"] += 2.0
    if EXTRACTION.search(content):
        scores["extraction"] += 2.0
    if MATH.search(content):
        scores["math"] += 2.0
    if REASONING.search(content):
        scores["reasoning"] += 1.5
    return scores


def _task_type(content):
    scores = _task_scores(content)
    task, score = max(scores.items(), key=lambda item: item[1])
    return task if score > 0 else "general"


def _base_tokens(content, mode, artifact_mimes, tools_required, required_tokens):
    task = _task_type(content)
    tokens = ["coding" if task == "coding" else "general"]
    if task in {"reasoning", "math"} or mode == "thinking":
        tokens.append("reasoning")
    if tools_required:
        tokens.append("tools")
    if any(mime.startswith("image/") for mime in artifact_mimes):
        tokens.append("vision")
    if required_tokens is not None:
        tokens.append(
            "input:"
            + ("small" if required_tokens <= 4_096 else "medium" if required_tokens <= 32_768 else "large")
        )
    return tokens


def routing_context(
    content,
    mode,
    artifact_mimes,
    tools_required,
    required_tokens=None,
    *,
    intent_text=None,
    evidence_text="",
    system_text="",
    request_kind="initial",
):
    """Return the exact feature key alongside its reusable coarse ancestors.

    ``content`` is the user's intent.  ``evidence_text`` (tool output, error
    bodies, plan progress) and ``system_text`` are deliberately *not* part of
    the feature key: letting them leak into the classifier made every tool turn
    look like a new task and made an agent's coding system prompt dominate even
    a translation request.  They remain available to callers for token
    accounting, never for classification.
    """
    content = intent_text if intent_text is not None else (content or "")
    content = content or ""
    tokens = _base_tokens(content, mode, artifact_mimes, tools_required, required_tokens)
    size = tokens[-1].removeprefix("input:") if tokens[-1].startswith("input:") else "small"
    task = _task_type(content)
    if request_kind == "summary":
        # A compression turn is its own route: it must not inherit the coding /
        # reasoning feedback of the conversation that triggered it.
        task = "summary"
    if size == "large" or task in {"reasoning", "math"}:
        difficulty = "high"
    elif size == "medium" or task == "coding":
        difficulty = "mid"
    else:
        difficulty = "low"
    extra = ["lang:" + ("ja" if JAPANESE.search(content) else "en"), "task:" + task, "diff:" + difficulty]
    coarse = ":".join(tokens)
    legacy = ":".join(token for token in tokens if not token.startswith("input:"))
    return RouteProfile(exact=":".join([*tokens, *extra]), coarse=coarse, legacy=legacy)


def routing_profile(
    content,
    mode,
    artifact_mimes,
    tools_required,
    required_tokens=None,
    *,
    intent_text=None,
    request_kind="initial",
):
    """A deliberately small, stable, non-user-visible feature key."""
    return routing_context(
        content,
        mode,
        artifact_mimes,
        tools_required,
        required_tokens,
        intent_text=intent_text,
        request_kind=request_kind,
    ).coarse


def estimate_tokens(parts, attachment_bytes=0, model_id=""):
    from mix_agent.context import budget as context_budget

    return context_budget.estimate_for_routing(list(parts or []), attachment_bytes, model_id)


def _feedback_weight(created_at, current):
    """Recency weight for explicit feedback (180-day horizon, 60-day half-life)."""
    if not created_at:
        return 1.0
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=current.tzinfo)
    age_days = max(0.0, (current - created_at).total_seconds() / 86_400.0)
    if age_days > FEEDBACK_MAX_AGE_DAYS:
        return 0.0
    return 0.5 ** (age_days / FEEDBACK_HALF_LIFE_DAYS)


def _scores(db, owner_id, levels, current=None):
    """Weighted, decayed feedback counts across the profile hierarchy."""
    current = current or now()
    results = defaultdict(lambda: [0.0, 0.0])
    for item in db.scalars(select(Feedback).where(Feedback.owner_id == owner_id)):
        data = item.data
        weight = levels.get(data.get("profile"))
        if not weight:
            continue
        weight *= _feedback_weight(item.created_at, current)
        if weight <= 0:
            continue
        if data.get("value") == "up":
            results[data["model_id"]][0] += weight
        elif data.get("value") == "down":
            results[data["model_id"]][1] += weight
    return results


def _speed_scores(details):
    """Convert comparable timing evidence into a bounded routing signal."""
    result = {model_id: 0.0 for model_id in details}
    for value_key, evidence_key, maximum, eligible in (
        ("first_output_ms", "first_output_evidence", 0.10, lambda item: True),
        ("completion_value", "completion_evidence", 0.10, lambda item: item["completion_normalized"]),
        # Raw completion time is only comparable with other providers that also
        # lack token usage; never compare milliseconds with milliseconds/token.
        ("completion_value", "completion_evidence", 0.06, lambda item: not item["completion_normalized"]),
    ):
        known = [
            item[value_key]
            for item in details.values()
            if item[value_key] is not None and item[evidence_key] >= 3.0 and eligible(item)
        ]
        if len(known) < 2:
            continue
        reference = sorted(known)[len(known) // 2]
        for model_id, item in details.items():
            value = item[value_key]
            if value is None or value <= 0 or item[evidence_key] < 3.0 or not eligible(item):
                continue
            evidence = min(1.0, item[evidence_key] / 3.0)
            # Log comparison resists one pathological slow sample dominating.
            result[model_id] += maximum * evidence * max(-1.0, min(1.0, math.log(reference / value)))
    return result


def _provider_is_local(provider_data):
    # Callers pass `Provider.data`; wrapping it again under a "data" key made
    # every local runtime look like a paid cloud provider.
    data = provider_data or {}
    if data.get("kind") in {"ollama", "lmstudio"}:
        return True
    base_url = str(data.get("base_url") or data.get("baseUrl") or "").casefold()
    return any(
        marker in base_url
        for marker in ("127.0.0.1", "localhost", "::1", "host.docker.internal", "192.168.", "10.", "172.16.")
    )


def _cost_scores(costs, local_ids=()):
    """Reward candidates that are cheaper than the comparable median.

    A local runtime is genuinely free at the margin.  The old scoring dropped
    every ``cost <= 0`` value, so ``priority=cost`` could never reward the one
    category that actually costs nothing.
    """
    result = {model_id: 0.0 for model_id in costs}
    local = set(local_ids)
    known = [
        0.0 if model_id in local else cost
        for model_id, cost in costs.items()
        if model_id in local or (cost is not None and cost > 0)
    ]
    if not known:
        return result
    reference = sorted(known)[len(known) // 2]
    for model_id, cost in costs.items():
        if model_id in local:
            result[model_id] = 1.0
            continue
        if cost is None or cost <= 0 or reference <= 0:
            continue
        result[model_id] = max(-1.0, min(1.0, math.log(reference / cost)))
    return result


def _thompson_tiebreak(tied, request_key):
    """Resolve exact score ties by a deterministic per-request Beta draw."""

    def draw(entry):
        _, model, up, down, prior_up, prior_down = entry
        seeded = hashlib.sha256((request_key + model.id).encode()).digest()
        # Deterministic tie-break, not a security decision: the same request
        # key must always resolve the same tie.
        return random.Random(seeded).betavariate(prior_up + up, prior_down + down)  # noqa: S311

    return sorted(
        tied,
        key=lambda entry: (-draw(entry), hashlib.sha256((request_key + entry[1].id).encode()).hexdigest()),
    )


SUMMARY_WEIGHTS = {"quality_strength": 1.0, "speed_scale": 1.0, "cost_weight": 0.70, "explore": 0.0}
SUMMARY_MAX_QUALITY = 0.72


def select_auto_model(
    db,
    owner_id,
    allowed_ids,
    content,
    mode,
    artifact_mimes,
    tools_required,
    context_parts,
    reserved_output_tokens,
    request_key,
    attachment_bytes=0,
    excluded_model_ids=(),
    prefer_other_provider_than=None,
    current_model_id=None,
    priority="balanced",
    request_kind="initial",
    intent_text=None,
    system_text="",
    summary=False,
):
    """Return a selected Model plus auditable local routing details, or a reason.

    Every provider call is one decision.  ``request_kind`` changes the policy
    (summary is cost-first; retry prefers another provider; tool_continue
    allows a genuinely better specialist to take over) while all kinds share
    the same hard filters.  ``intent_text`` is the only text used to classify
    the task; ``system_text`` and tool evidence never leak into the profile.
    """
    request_kind = request_kind if request_kind in REQUEST_KINDS else "initial"
    summary = summary or request_kind == "summary"
    weights = dict(SUMMARY_WEIGHTS if summary else PRIORITIES.get(priority, PRIORITIES["balanced"]))
    required_tokens = estimate_tokens(context_parts, attachment_bytes) + reserved_output_tokens
    context = routing_context(
        content,
        mode,
        artifact_mimes,
        tools_required,
        required_tokens,
        intent_text=intent_text,
        system_text=system_text,
        request_kind=request_kind,
    )
    profile = context.exact
    task = _task_type(intent_text if intent_text is not None else content)
    if request_kind == "summary":
        task = "summary"
    candidates, excluded, skipped = [], defaultdict(int), set(excluded_model_ids)
    for model in db.scalars(select(Model).where(Model.owner_id == owner_id, Model.id.in_(allowed_ids))):
        data, caps = model.data, effective_capabilities(model.data)
        if model.id in skipped:
            continue
        if not is_auto_chat_eligible(data):
            excluded["chat"] += 1
            continue
        context_window = data.get("context_window")
        if context_window and required_tokens > context_window:
            excluded["context"] += 1
            continue
        # API-provided and manual windows above are authoritative.  For unknown
        # windows only, avoid retrying a request size already proven to fail.
        learned_ceiling = context_failure_ceiling(db, owner_id, model.id) if not context_window else None
        if learned_ceiling and required_tokens >= learned_ceiling:
            excluded["context"] += 1
            continue
        if any(mime.startswith("image/") for mime in artifact_mimes) and caps.get("vision") is not True:
            excluded["vision"] += 1
            continue
        if tools_required and caps.get("tools") is not True:
            excluded["tools"] += 1
            continue
        candidates.append((model, caps, context_window))
    if not candidates:
        details = "、".join(
            {
                "chat": "通常チャット",
                "context": "Context Window",
                "vision": "Vision",
                "tools": "Tool Calling",
            }[k]
            for k in excluded
        )
        reason = "Autoで使用可能なモデルに必要な " + (details or "条件") + " を満たすものがありません。"
        return None, {
            "policy_version": POLICY_VERSION,
            "request_kind": request_kind,
            "profile": profile,
            "candidate_count": 0,
            "required_tokens": required_tokens,
            "reason": reason,
            "reason_codes": ["no_candidate"],
        }

    provider_ids = {model.data.get("provider_id") for model, _, _ in candidates}
    providers = {
        provider.id: provider.data
        for provider in db.scalars(
            select(Provider).where(Provider.owner_id == owner_id, Provider.id.in_(provider_ids))
        )
    }
    local_ids = {
        model.id
        for model, _, _ in candidates
        if _provider_is_local(providers.get(model.data.get("provider_id"), {}))
    }
    # Summary turns must not spend frontier money just because the model is
    # better at reasoning.  Unknown-quality models stay eligible (they are often
    # the local/cheap option), but a known strong model is filtered out.
    if summary:
        kept = []
        for model, caps, window in candidates:
            quality = quality_prior(model.data, task=task)
            if quality is not None and quality > SUMMARY_MAX_QUALITY:
                excluded["quality"] += 1
                continue
            kept.append((model, caps, window))
        candidates = kept or candidates

    outcomes = _scores(db, owner_id, context.levels)
    total = sum(up + down for up, down in outcomes.values())
    ranked = []
    context_usage = {}
    quality_details = {}
    scope = "summary" if request_kind == "summary" else usage_scope(mode, tools_required)
    events = _events(db, owner_id, now())
    reliability_details = {}
    speed_details = {}
    costs = {}
    has_other_provider = prefer_other_provider_than and any(
        model.data.get("provider_id") != prefer_other_provider_than for model, _, _ in candidates
    )
    for model, _caps, context_window in candidates:
        quality = quality_prior(model.data, task=task)
        quality_details[model.id] = quality
        estimated = request_cost(model.data, required_tokens, reserved_output_tokens)
        costs[model.id] = 0.0 if model.id in local_ids else estimated
        usage = required_tokens / context_window if context_window else None
        context_usage[model.id] = {
            "window": context_window,
            "usage_ratio": usage,
            "penalty": max(0, usage - 0.5) * 0.1 if usage is not None else 0,
        }
        health = reliability(
            db,
            owner_id,
            model.id,
            model.data.get("provider_id"),
            scope,
            profile=context.accepted,
            events=events,
        )
        reliability_details[model.id] = health
        speed_details[model.id] = speed(
            db,
            owner_id,
            model.id,
            model.data.get("provider_id"),
            scope,
            profile=context.accepted,
            events=events,
        )
    speed_scores = _speed_scores(speed_details)
    cost_scores = _cost_scores(costs, local_ids)
    candidate_scores = {}
    for model, _caps, _context_window in candidates:
        up, down = outcomes[model.id]
        quality = quality_details[model.id]
        # A known tier becomes a mild Beta pseudo-count prior; unknown stays at
        # the historical Beta(8, 8) so existing behaviour is unchanged.
        if quality is None:
            prior_up = prior_down = 8.0
        else:
            prior_up = 8.0 + weights["quality_strength"] * quality
            prior_down = 8.0 + weights["quality_strength"] * (1.0 - quality)
        count = up + down
        mean = (up + prior_up) / (count + prior_up + prior_down)
        exploration = 0.0
        if weights["explore"]:
            exploration = weights["explore"] * math.sqrt(
                2
                * math.log(total + (prior_up + prior_down) * len(candidates) + 1)
                / (count + prior_up + prior_down)
            )
        reasoning_bonus = 0.04 if mode == "thinking" and _caps.get("reasoning") is True else 0
        context_penalty = context_usage[model.id]["penalty"]
        health = reliability_details[model.id]
        provider_retry_penalty = (
            1.0 if has_other_provider and model.data.get("provider_id") == prefer_other_provider_than else 0
        )
        # Continuity keeps a stable tool loop from flapping; a tool_continue
        # turn deliberately gets a weaker bonus so a genuine specialist can
        # take over mid-Run.
        continuity_bonus = 0.0
        if model.id == current_model_id:
            continuity_bonus = 0.01 if request_kind == "tool_continue" else 0.03
        score = (
            mean
            + exploration
            + reasoning_bonus
            + speed_scores[model.id] * weights["speed_scale"]
            + cost_scores[model.id] * weights["cost_weight"]
            + continuity_bonus
            - context_penalty
            - health["penalty"]
            - provider_retry_penalty
        )
        ranked.append((score, model, up, down, prior_up, prior_down))
        candidate_scores[model.id] = {
            "score": round(score, 8),
            "quality": quality,
            "feedback": {"up": round(up, 6), "down": round(down, 6)},
            "exploration": round(exploration, 8),
            "speed": round(speed_scores[model.id], 8),
            "cost": costs[model.id],
            "cost_score": round(cost_scores[model.id], 8),
            "context_penalty": round(context_penalty, 8),
            "reliability_penalty": round(health["penalty"], 8),
            "continuity": continuity_bonus,
            "local": model.id in local_ids,
            "filter": "passed",
        }
    best = max(entry[0] for entry in ranked)
    tied = [entry for entry in ranked if abs(entry[0] - best) < 1e-12]
    # Stable per request: exact ties use a seeded Beta draw, so a candidate with
    # stronger feedback is favoured without introducing cross-request randomness.
    ordered = _thompson_tiebreak(tied, request_key) if len(tied) > 1 else tied
    score, selected, up, down, _, _ = ordered[0]
    selected_health = reliability_details[selected.id]
    remaining = sorted((entry[0] for entry in ranked if entry[1].id != selected.id), reverse=True)
    runner_up = None
    if remaining:
        runner_up_score = remaining[0]
        runner = next(
            entry[1]
            for entry in sorted(ranked, key=lambda item: item[0], reverse=True)
            if entry[1].id != selected.id
        )
        runner_up = {"model_id": runner.id, "score": round(runner_up_score, 8)}
    margin = round(score - (runner_up["score"] if runner_up else score), 8)
    reason_parts = ["Auto: " + profile + " (" + priority + ") の実績・探索度・既知Contextの余裕から選択"]
    reason_codes = ["selected.best_utility"]
    if selected_health["reason"]:
        reason_parts.append(selected_health["reason"])
        reason_codes.append("reliability.caution")
    if (
        speed_details[selected.id]["first_output_ms"] is not None
        or speed_details[selected.id]["completion_value"] is not None
    ):
        reason_parts.append("応答速度の実績も考慮")
        reason_codes.append("speed.measured")
    if quality_details[selected.id] is not None:
        reason_parts.append("モデル能力の事前知識も考慮")
        reason_codes.append("quality.prior")
    if cost_scores[selected.id]:
        reason_parts.append("コスト効率も考慮")
        reason_codes.append("cost.efficient")
    if selected.id in local_ids:
        reason_codes.append("local.free")
    avoided = [
        item["reason"] for key, item in reliability_details.items() if key != selected.id and item["reason"]
    ]
    if avoided and not selected_health["reason"]:
        reason_parts.append(avoided[0])
        reason_codes.append("avoided.unhealthy")
    return selected, {
        "policy_version": POLICY_VERSION,
        "request_kind": request_kind,
        "selected_id": selected.id,
        "profile": profile,
        "coarse_profile": context.coarse,
        "priority": priority,
        "task": task,
        "candidate_count": len(candidates),
        "candidate_ids": [model.id for model, _, _ in candidates],
        "required_tokens": required_tokens,
        "context_usage": context_usage,
        "feedback": {"up": up, "down": down},
        "quality": quality_details,
        "candidate_scores": candidate_scores,
        "score": round(score, 8),
        "runner_up": runner_up,
        "margin": margin,
        "cost": {"selected": costs.get(selected.id), "score": cost_scores.get(selected.id, 0.0)},
        "speed": {"score": speed_scores[selected.id], **speed_details[selected.id]},
        "reliability": {
            "scope": scope,
            "success_probability": selected_health["success_probability"],
            "model_cooldown": bool(selected_health["model_cooldown_until"]),
            "provider_cooldown": bool(selected_health["provider_cooldown_until"]),
            "summary": selected_health["reason"] or (avoided[0] if avoided else None),
        },
        "reason_codes": reason_codes,
        "reason": "。".join(reason_parts),
    }


def record_decision(db, owner_id, run_id, selection, *, step=None, attempt=None, outcome=None):
    """Persist a routing decision without prompt text.

    Callers pass the exact ``select_auto_model`` detail blob.  The helper trims
    the per-candidate map to the top eight by score so a long Auto list cannot
    turn one decision into an unbounded JSON row.
    """
    if not selection or not hasattr(db, "add"):
        return None
    candidates = selection.get("candidate_scores") or {}
    top = dict(sorted(candidates.items(), key=lambda item: item[1].get("score", 0.0), reverse=True)[:8])
    data = {
        "policy_version": selection.get("policy_version", POLICY_VERSION),
        "request_kind": selection.get("request_kind", "initial"),
        "profile": selection.get("profile"),
        "priority": selection.get("priority"),
        "task": selection.get("task"),
        "selected_model_id": selection.get("selected_id") or selection.get("model_record_id"),
        "candidate_ids": selection.get("candidate_ids", []),
        "candidate_scores": top,
        "score": selection.get("score"),
        "runner_up": selection.get("runner_up"),
        "margin": selection.get("margin"),
        "reason_codes": selection.get("reason_codes", []),
        "required_tokens": selection.get("required_tokens"),
        "step": step,
        "attempt": attempt,
        "outcome": outcome,
    }
    current = now()
    db.execute(
        delete(AutoDecision).where(
            AutoDecision.owner_id == owner_id,
            AutoDecision.created_at < current - timedelta(days=90),
        )
    )
    decision = AutoDecision(owner_id=owner_id, run_id=run_id, data=data)
    db.add(decision)
    return decision


def select_summary_model(
    db,
    owner_id,
    allowed_ids,
    content,
    context_parts,
    request_key,
    reserved_output_tokens=2048,
    attachment_bytes=0,
):
    """Choose the cheapest capable model for a history-compression turn.

    Summary turns are still API requests, so they are routed through the same
    hard filters and audit fields as any other turn, but with a cost-first
    policy and a quality ceiling.  Returns ``(None, details)`` when nothing
    fits; callers fall back to the serving model.
    """
    return select_auto_model(
        db,
        owner_id,
        allowed_ids,
        content,
        "chat",
        [],
        False,
        context_parts,
        reserved_output_tokens,
        request_key,
        attachment_bytes,
        priority="cost",
        request_kind="summary",
        summary=True,
    )
