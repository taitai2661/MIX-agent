"""Anthropic Messages request assembly.

Kept out of ``adapters.py`` so the wire translation (message merging, image
blocks, tool schemas, cache breakpoints) is testable on its own and the
transport module stays within its size budget.
"""

from __future__ import annotations

from mix_agent.providers import prompt_cache
from mix_agent.providers.reasoning import request_options


def _wire_messages(messages):
    """Merge consecutive same-role turns into the Anthropic message shape."""
    wire: list[dict] = []
    system = ""
    for m in messages:
        if m["role"] == "system":
            system = m["content"]
            continue
        if m["role"] == "tool":
            entry = {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": m["call_id"], "content": m["content"]}],
            }
        else:
            # Merging turns and appending images must not mutate replay history.
            content = list(m.get("native") or [{"type": "text", "text": m["content"] or " "}])
            for image in m.get("images", []):
                mime, encoded = image[5:].split(";base64,", 1)
                content.append(
                    {"type": "image", "source": {"type": "base64", "media_type": mime, "data": encoded}}
                )
            entry = {"role": m["role"], "content": content}
        if wire and wire[-1]["role"] == entry["role"]:
            wire[-1]["content"].extend(entry["content"])
        else:
            wire.append(entry)
    return wire, system


def build_request(model, messages, tools, mode, settings, *, cache: bool = False) -> dict:
    """Return the kwargs for one ``messages.stream`` call.

    Breakpoint budget (four per request): end of the tool list, end of the
    cache-stable half of the system head, and up to two message tails. The
    first tool-enabled agent step also seeds the next step's history prefix.
    """
    wire, system = _wire_messages(messages)
    wire_tools = [
        {"name": t["model_name"], "description": t["description"], "input_schema": t["input_schema"]}
        for t in tools
    ]
    system_arg = system
    if cache:
        wire_tools = prompt_cache.mark_tools(wire_tools, cache=True)
        used = 1 if wire_tools else 0
        system_arg = prompt_cache.system_blocks(system, cache=True)
        used += 1 if isinstance(system_arg, list) else 0
        seed_history = mode != "chat" and tools and not settings.get("_tools_disabled")
        if seed_history or int(settings.get("_cache_step") or 0) > 1:
            wire = prompt_cache.mark_messages(wire, cache=True, budget=prompt_cache.MAX_BREAKPOINTS - used)
    args = {
        "model": model,
        "system": system_arg,
        "messages": wire,
        "max_tokens": settings.get("max_output_tokens", 4096),
        "tools": wire_tools,
    }
    options = request_options(settings)
    if options is not None:
        args.update(options)
        if not tools:
            args.pop("tools", None)
    elif mode != "chat":
        args["thinking"] = {"type": "enabled", "budget_tokens": min(1024, args["max_tokens"] - 1)}
    if settings.get("_tool_probe"):
        args["tool_choice"] = {"type": "tool", "name": "mix_tool_probe"}
    elif settings.get("_tools_disabled") and args.get("tools"):
        if "thinking" in args:
            # Extended thinking rejects a forced tool_choice, so this one turn
            # falls back to dropping the list (and its cache prefix).
            args.pop("tools", None)
        else:
            # Keep the tool list (it is the first cached prefix segment) and
            # forbid calls instead, so a limit-reached turn still hits cache.
            args["tool_choice"] = {"type": "none"}
    return args
