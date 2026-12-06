"""Resolve reasoning once per run; never infer API support from a mode alone."""

import re

REASONING_EFFORTS = ("low", "medium", "high", "xhigh", "max")

# Desktop provider mapping for Gemini 2.5-style budgets.
GEMINI_BUDGET_BY_EFFORT = {
    "low": 1024,
    "medium": 4096,
    "high": 16384,
    "xhigh": 32768,
    "max": 32768,
}

# Anthropic budget_tokens mapping for extended-thinking models.
ANTHROPIC_BUDGET_BY_EFFORT = {
    "low": 1024,
    "medium": 2048,
    "high": 4096,
    "xhigh": 8192,
    "max": 16000,
}

GEMINI_LEVEL_BY_EFFORT = {
    "low": "low",
    "medium": "medium",
    "high": "high",
    # xhigh/max have limited model support on Gemini 3; cap to high so a
    # stored "max" never 400s on models that only accept low/medium/high.
    "xhigh": "high",
    "max": "high",
}


def _thinking_effort(settings: dict, default: str) -> str:
    effort = settings.get("reasoning_effort", default)
    if effort not in REASONING_EFFORTS:
        raise ValueError("Thinkingのreasoning_effortはlow以上に設定してください。")
    return effort


def reasoning_control(kind: str, model: str) -> str | None:
    if kind in ("openai", "openrouter"):
        return kind
    if kind == "anthropic":
        if re.match(r"^claude-(opus|sonnet)-4-[678](?:-|$)", model):
            return "anthropic_adaptive"
        if re.fullmatch(
            r"claude-(?:(?:opus|sonnet|haiku)-4(?:-[15])?|3-7-sonnet)(?:-(?:\d{8}|latest))?", model
        ):
            return "anthropic_budget"
    if kind == "gemini":
        if model.startswith("gemini-2.5-"):
            return "gemini_budget"
        if re.match(r"^gemini-3(?:\.\d+)?-", model):
            return "gemini_level"
    # Ollama/LM Studio/generic compatible endpoints do not share a verified
    # reasoning-control protocol. A capability override alone is insufficient.
    return None


def resolve_reasoning(kind: str, model: str, caps: dict, mode: str, settings: dict) -> dict:
    if mode == "agent":
        return {"policy": "legacy"}
    control = reasoning_control(kind, model)
    if caps.get("reasoning") is not True or control is None:
        # Thinking is also useful with ordinary inference: the run loop can
        # still make several tool-assisted steps.  Do not send unverified
        # provider-specific reasoning parameters in that case.
        return {
            "policy": "tool_assisted" if mode == "thinking" else "off",
            "request": {},
            "summary": False,
        }
    auto = mode == "chat"
    request = {}
    if control == "openai":
        effort = "low" if auto else _thinking_effort(settings, "medium")
        request = {
            "reasoning": {"summary": "auto", "effort": effort},
            "include": ["reasoning.encrypted_content"],
        }
    elif control == "openrouter":
        effort = "low" if auto else _thinking_effort(settings, "medium")
        request = {
            "extra_body": {
                "reasoning": {"enabled": True, "effort": effort},
                "provider": {"require_parameters": True},
            }
        }
    elif control == "anthropic_adaptive":
        effort = "low" if auto else _thinking_effort(settings, "high")
        request = {"thinking": {"type": "adaptive"}, "output_config": {"effort": effort}}
    elif control == "anthropic_budget":
        maximum = settings.get("max_output_tokens", 4096)
        if not isinstance(maximum, int) or isinstance(maximum, bool) or maximum <= 1024:
            raise ValueError("このモデルの思考にはmax_output_tokensを1024より大きく設定してください。")
        if auto:
            budget = 1024
        elif "reasoning_effort" in settings:
            effort = _thinking_effort(settings, "low")
            budget = min(ANTHROPIC_BUDGET_BY_EFFORT[effort], maximum - 1)
            if budget < 1024:
                raise ValueError("このモデルの思考にはmax_output_tokensを1024より大きく設定してください。")
        else:
            budget = 1024
        request = {"thinking": {"type": "enabled", "budget_tokens": budget}}
    elif control == "gemini_budget":
        if auto:
            budget = -1
        elif "reasoning_effort" in settings:
            effort = _thinking_effort(settings, "medium")
            budget = GEMINI_BUDGET_BY_EFFORT[effort]
        else:
            budget = 1024
        request = {"thinking_config": {"include_thoughts": True, "thinking_budget": budget}}
    elif control == "gemini_level":
        if auto:
            level = "low"
        elif "reasoning_effort" in settings:
            effort = _thinking_effort(settings, "high")
            level = GEMINI_LEVEL_BY_EFFORT[effort]
        else:
            level = "high"
        request = {"thinking_config": {"include_thoughts": True, "thinking_level": level}}
    return {
        "policy": "auto" if auto else "required",
        "control": control,
        "request": request,
        "summary": not model.startswith("claude-3-7-"),
    }


def show_summary(mode: str, settings: dict) -> bool:
    resolved = settings.get("_resolved_reasoning")
    if resolved is None or resolved["policy"] == "legacy":
        return mode != "chat"
    return resolved["summary"]


def request_options(settings: dict) -> dict | None:
    resolved = settings.get("_resolved_reasoning")
    if resolved is None or resolved["policy"] == "legacy":
        return None
    return resolved["request"]
