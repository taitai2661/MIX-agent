"""Local, deterministic quality and cost priors for Auto model routing.

No provider calls happen here: quality comes from static capability tiers and
an identifier-derived parameter-size heuristic, while cost reuses the pricing
already resolved and stored on each model record (see ``mix_agent.pricing``).
"""

from __future__ import annotations

import re

from mix_agent import pricing

# Coarse capability tiers for well-known families.  The longest matching prefix
# wins, so a specific family always beats a generic one within the same kind.
_TIERS: dict[str, tuple[tuple[str, float], ...]] = {
    "openai": (
        ("gpt-5", 0.90),
        ("gpt-4.1-mini", 0.55),
        ("gpt-4.1", 0.78),
        ("gpt-4o-mini", 0.45),
        ("gpt-4o", 0.70),
        ("o4-mini", 0.60),
        ("o3", 0.85),
        ("o1", 0.78),
        ("gpt-4", 0.55),
    ),
    "anthropic": (
        ("claude-opus", 0.90),
        ("claude-sonnet", 0.75),
        ("claude-haiku", 0.48),
        ("claude-3", 0.55),
    ),
    "gemini": (
        ("gemini-3", 0.88),
        ("gemini-2.5-pro", 0.85),
        ("gemini-2.5-flash", 0.58),
        ("gemini-2", 0.62),
        ("gemini-1.5-pro", 0.58),
        ("gemini-1.5-flash", 0.42),
    ),
    # Open-weight families are the bulk of an Ollama / LM Studio / vLLM Auto
    # list.  Without a family prior they were ranked by parameter count alone,
    # which put a general 70B ahead of a coding-specialised 30B for code turns.
    "open_weight": (
        ("qwen3-coder", 0.78),
        ("qwen2.5-coder", 0.72),
        ("qwen3", 0.68),
        ("qwen2.5", 0.60),
        ("deepseek-coder", 0.72),
        ("deepseek-r1", 0.82),
        ("deepseek-v3", 0.76),
        ("deepseek", 0.65),
        ("llama-4", 0.70),
        ("llama-3.3", 0.64),
        ("llama-3.1", 0.58),
        ("llama", 0.50),
        ("mistral-large", 0.66),
        ("mistral", 0.45),
        ("mixtral", 0.52),
        ("glm-4", 0.62),
        ("kimi-k2", 0.76),
        ("kimi", 0.62),
    ),
}

# A family name tells us the general tier; the task tells us whether a model's
# specialisation is relevant.  These are deliberately small corrections, not a
# second ranking system.
_TASK_BIAS = {
    "coding": (("coder", 0.10), ("code", 0.06), ("qwen", 0.03)),
    "reasoning": (("r1", 0.08), ("reason", 0.08), ("thinking", 0.06), ("o1", 0.05), ("o3", 0.06)),
    "math": (("math", 0.08), ("r1", 0.05)),
    "vision": (("vision", 0.10), ("vl", 0.04)),
    "translation": (("translate", 0.06),),
}

# Parameter count in billions, e.g. ``...-70b`` or ``...-1.5b``.
_SIZE = re.compile(r"(?:^|[^0-9.])(\d+(?:\.\d+)?)\s*b(?:[^a-z]|$)", re.IGNORECASE)
_SIZE_TIERS = (
    (200, 0.85),
    (100, 0.78),
    (60, 0.68),
    (30, 0.55),
    (12, 0.45),
    (6, 0.35),
    (2, 0.22),
)


def _identifier(model_data):
    return str(model_data.get("model_id") or "").casefold().removeprefix("models/")


def _tier(identifier):
    best = None
    for entries in _TIERS.values():
        for candidate in (identifier, identifier.rsplit("/", 1)[-1]):
            for prefix, value in entries:
                if candidate.startswith(prefix) and (best is None or len(prefix) > best[0]):
                    best = (len(prefix), value)
    return best[1] if best else None


def _size(identifier):
    match = _SIZE.search(identifier)
    if not match:
        return None
    try:
        parameters = float(match.group(1))
    except ValueError:
        return None
    for threshold, value in _SIZE_TIERS:
        if parameters >= threshold:
            return value
    return 0.15


def effective_flags(model_data):
    flags = {}
    flags.update(model_data.get("capabilities") or {})
    flags.update(model_data.get("overrides") or {})
    return flags


def quality_prior(model_data, provider_kind=None, task=None):
    """Return a neutral capability prior in ``[0, 1]`` or ``None`` if unknown.

    ``task`` is an optional routing intent (coding / reasoning / vision / …).
    It applies only a small specialisation nudge, so a strong general model can
    still win a coding request when its track record is better.
    """
    identifier = _identifier(model_data)
    if not identifier:
        return None
    tier_value = _tier(identifier)
    size_value = _size(identifier)
    if tier_value is not None and size_value is not None:
        # Open-weight families carry both a family baseline and a parameter
        # count.  Blending keeps a 70B above an 8B sibling while still letting
        # a coder-specialised 30B beat a general 70B for code.
        value = tier_value * 0.6 + size_value * 0.4
    elif tier_value is not None:
        value = tier_value
    elif size_value is not None:
        value = size_value
    else:
        return None
    # Size alone understates reasoning-tuned models, so nudge known reasoners up.
    if effective_flags(model_data).get("reasoning") is True:
        value = min(1.0, value + 0.04)
    for needle, bonus in _TASK_BIAS.get(task or "", ()):
        if needle in identifier:
            value = min(1.0, value + bonus)
            break
    return value


def request_cost(model_data, input_tokens, output_tokens):
    """Return an estimated USD cost for one request, or ``None`` when unknown."""
    prices, _ = pricing.resolve(model_data)
    if not prices:
        return None
    return pricing.estimate(prices, input_tokens=input_tokens, output_tokens=output_tokens)
