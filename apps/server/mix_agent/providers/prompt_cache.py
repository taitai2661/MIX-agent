"""Prompt-cache wire helpers shared by the provider transports.

A provider caches the longest unchanged prefix of ``tools -> system ->
messages``. This module owns where the breakpoints go and how many are used, so
the transports stay thin and the policy is testable without a network call.

Anthropic allows at most four ``cache_control`` blocks per request; exceeding
that is a 400, so every helper takes the remaining budget into account.
"""

from __future__ import annotations

from mix_agent.context import head_blocks

CACHE_CONTROL = {"type": "ephemeral"}
MAX_BREAKPOINTS = 4


def wants_prompt_cache(provider) -> bool:
    """Whether a provider row opted out of prompt-cache markers.

    Caching is on by default: the markers are inert on a provider that ignores
    them, and a gateway that rejects them is handled by the transport's
    one-shot fallback. An operator who runs a strict proxy can still turn them
    off per provider.
    """
    if not isinstance(provider, dict):
        return True
    if provider.get("prompt_caching") is False:
        return False
    extra = provider.get("extra_config")
    if isinstance(extra, dict) and extra.get("prompt_caching") is False:
        return False
    return True


def system_blocks(system_text: str, *, cache: bool):
    """Return the ``system`` argument, split at the cache-stable boundary.

    The stable half (system prose + Memory / Skills / Knowledge) is byte-identical
    for every step of a run, so the breakpoint sits at its end; the half the
    engine rewrites mid-run (prior summary, task state) is sent uncached instead
    of invalidating everything before it.
    """
    if not system_text:
        return ""
    if not cache:
        return system_text
    stable, dynamic = head_blocks.split_cacheable(system_text)
    blocks: list[dict] = []
    if stable:
        blocks.append({"type": "text", "text": stable, "cache_control": dict(CACHE_CONTROL)})
    if dynamic:
        blocks.append({"type": "text", "text": dynamic})
    return blocks or system_text


def mark_tools(wire_tools: list[dict], *, cache: bool) -> list[dict]:
    """Put one breakpoint at the end of the tool list."""
    if not cache or not wire_tools:
        return wire_tools
    return [*wire_tools[:-1], {**wire_tools[-1], "cache_control": dict(CACHE_CONTROL)}]


def mark_messages(wire: list[dict], *, cache: bool, budget: int) -> list[dict]:
    """Put breakpoints at the end of the newest messages.

    Marking the tail is what makes a growing conversation cheap: step N writes a
    cache entry at its last message, and step N+1 — which contains that exact
    prefix plus new turns — reads it back. Two markers keep a hit available even
    when the very last block changed.
    """
    if not cache or budget <= 0 or not wire:
        return wire
    targets: list[int] = []
    for index in range(len(wire) - 1, -1, -1):
        content = wire[index].get("content")
        if not isinstance(content, list) or not content:
            continue
        last = content[-1]
        if not isinstance(last, dict) or last.get("type") in {"thinking", "redacted_thinking"}:
            continue
        if "cache_control" not in last:
            targets.append(index)
        if len(targets) >= min(2, budget):
            break
    if not targets:
        return wire
    marked = list(wire)
    for index in targets:
        entry = dict(marked[index])
        blocks = [dict(block) if isinstance(block, dict) else block for block in entry["content"]]
        last = blocks[-1]
        if isinstance(last, dict) and "cache_control" not in last:
            last["cache_control"] = dict(CACHE_CONTROL)
        entry["content"] = blocks
        marked[index] = entry
    return marked


def rejects_cache_control(exc) -> bool:
    """Whether a provider error looks like a refusal of the cache markers."""
    status = getattr(exc, "status_code", None)
    if status != 400:
        return False
    return "cache" in str(exc).casefold()
