"""Prompt-cache regressions: breakpoint placement and prefix stability.

A provider caches the longest unchanged prefix of tools -> system -> messages,
so these tests guard the two things that silently destroy a hit: a head whose
early bytes change mid-run, and breakpoints that never reach the growing
conversation.
"""

from mix_agent.context import budget as context_budget
from mix_agent.context import builder as context_builder
from mix_agent.context import head_blocks, retrievers
from mix_agent.context import task_state as task_state_mod
from mix_agent.providers import anthropic_wire, prompt_cache
from mix_agent.providers.adapters import Adapter
from mix_agent.runs.engine_support import refresh_task_state


def _window(size=200_000):
    return context_budget.resolve_window({"context_window": size})


def _head():
    blocks = {
        head_blocks.MEMORY: head_blocks.heading(head_blocks.MEMORY)
        + '\n- {"id": "m1", "content": "remember"}',
        head_blocks.SKILLS: head_blocks.heading(head_blocks.SKILLS) + '\n- {"id": "s1", "name": "deploy"}',
        head_blocks.KNOWLEDGE: head_blocks.heading(head_blocks.KNOWLEDGE)
        + '\n- {"id": "k1", "excerpt": "spec"}',
        head_blocks.PRIOR_SUMMARY: head_blocks.heading(head_blocks.PRIOR_SUMMARY) + "\nold summary",
        head_blocks.TASK_STATE: head_blocks.heading(head_blocks.TASK_STATE) + "\nGoal: ship it",
    }
    return head_blocks.render("You are MIX.", blocks)


# --- head layout -----------------------------------------------------------


def test_rewritable_blocks_render_last():
    head = _head()
    order = [key for key, _label in head_blocks.HEADINGS]
    assert order.index(head_blocks.TASK_STATE) == len(order) - 1
    assert order.index(head_blocks.PRIOR_SUMMARY) == len(order) - 2
    for key in head_blocks.STABLE_KEYS:
        assert order.index(key) < order.index(head_blocks.PRIOR_SUMMARY)
    # Parse/render still round-trips byte for byte.
    preamble, blocks = head_blocks.parse(head)
    assert head_blocks.render(preamble, blocks) == head


def test_split_cacheable_keeps_the_stable_prefix_intact():
    head = _head()
    stable, dynamic = head_blocks.split_cacheable(head)
    assert stable.startswith("You are MIX.")
    for key in head_blocks.STABLE_KEYS:
        assert head_blocks.heading(key) in stable
        assert head_blocks.heading(key) not in dynamic
    for key in head_blocks.DYNAMIC_KEYS:
        assert head_blocks.heading(key) in dynamic
    assert stable + "\n" + dynamic == head


def test_plan_update_does_not_touch_the_cached_prefix():
    head = _head()
    before, _ = head_blocks.split_cacheable(head)
    state = task_state_mod.validate({"goal": "ship it", "plan": ["a", "b"], "pending": ["c"]})
    rewritten = refresh_task_state(head, state)
    after, _ = head_blocks.split_cacheable(rewritten)
    assert after == before
    assert "pending: c" in rewritten


def test_compaction_summary_rewrite_does_not_touch_the_cached_prefix():
    head = _head()
    before, _ = head_blocks.split_cacheable(head)
    rewritten = head_blocks.with_block(head, head_blocks.PRIOR_SUMMARY, "brand new summary")
    after, _ = head_blocks.split_cacheable(rewritten)
    assert after == before
    assert "brand new summary" in rewritten


def test_builder_puts_retrieved_blocks_before_the_rewritable_ones():
    built = context_builder.build_initial(
        system_text="You are MIX.",
        prior_messages=[],
        current_message={"role": "user", "content": "hello"},
        task_goal="hello",
        memories=[{"id": "m1", "content": "remember"}],
        skills=[{"id": "s1", "name": "deploy", "created_at": "2026-01-01"}],
        knowledge=[{"id": "k1", "excerpt": "spec", "relevance": 0.42}],
        tools=[],
        window_info=_window(),
        model_id="test",
    )
    head = built["messages"][0]["content"]
    assert head.index(head_blocks.heading(head_blocks.MEMORY)) < head.index(
        head_blocks.heading(head_blocks.TASK_STATE)
    )
    # A moving score or timestamp in the head would invalidate the prefix on
    # every run for no informational gain.
    assert "relevance" not in head
    assert "created_at" not in head


def test_stable_items_drops_volatile_keys_only():
    projected = retrievers.stable_items(
        [{"id": "k1", "excerpt": "spec", "relevance": 0.42, "created_at": "2026-01-01"}]
    )
    assert projected == [{"id": "k1", "excerpt": "spec"}]


# --- breakpoint helpers ----------------------------------------------------


def test_system_blocks_marks_only_the_stable_half():
    blocks = prompt_cache.system_blocks(_head(), cache=True)
    assert isinstance(blocks, list) and len(blocks) == 2
    assert blocks[0]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in blocks[1]
    assert prompt_cache.system_blocks(_head(), cache=False) == _head()


def test_mark_tools_marks_the_last_tool_only():
    tools = [{"name": "a"}, {"name": "b"}]
    marked = prompt_cache.mark_tools(tools, cache=True)
    assert "cache_control" not in marked[0]
    assert marked[1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in tools[1]  # input untouched


def test_mark_messages_respects_the_budget_and_copies():
    wire = [
        {"role": "user", "content": [{"type": "text", "text": "one"}]},
        {"role": "assistant", "content": [{"type": "text", "text": "two"}]},
        {"role": "user", "content": [{"type": "text", "text": "three"}]},
    ]
    marked = prompt_cache.mark_messages(wire, cache=True, budget=2)
    assert marked[2]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    assert marked[1]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in marked[0]["content"][-1]
    assert "cache_control" not in wire[2]["content"][-1]
    single = prompt_cache.mark_messages(wire, cache=True, budget=1)
    assert "cache_control" not in single[1]["content"][-1]


def test_rejects_cache_control_only_for_400s():
    class _Error:
        status_code = 400

        def __str__(self):
            return "cache_control is not supported"

    class _Other:
        status_code = 500

        def __str__(self):
            return "cache_control is not supported"

    assert prompt_cache.rejects_cache_control(_Error()) is True
    assert prompt_cache.rejects_cache_control(_Other()) is False


def test_wants_prompt_cache_honours_an_opt_out():
    assert prompt_cache.wants_prompt_cache({"kind": "anthropic"}) is True
    assert prompt_cache.wants_prompt_cache({"kind": "anthropic", "prompt_caching": False}) is False
    assert prompt_cache.wants_prompt_cache({"extra_config": {"prompt_caching": False}}) is False


# --- Anthropic request -----------------------------------------------------

_TOOLS = [
    {"model_name": "search", "description": "search", "input_schema": {"type": "object"}},
    {"model_name": "write", "description": "write", "input_schema": {"type": "object"}},
]
_MESSAGES = [
    {"role": "system", "content": _head()},
    {"role": "user", "content": "hello"},
    {"role": "assistant", "content": "working"},
    {"role": "user", "content": "again"},
]


def _breakpoints(args):
    found = 0
    system = args["system"]
    if isinstance(system, list):
        found += sum(1 for block in system if "cache_control" in block)
    found += sum(1 for tool in args.get("tools") or [] if "cache_control" in tool)
    for entry in args["messages"]:
        found += sum(1 for block in entry["content"] if "cache_control" in block)
    return found


def test_anthropic_request_uses_four_breakpoints_on_a_later_step():
    args = anthropic_wire.build_request("claude", _MESSAGES, _TOOLS, "chat", {"_cache_step": 2}, cache=True)
    assert _breakpoints(args) == prompt_cache.MAX_BREAKPOINTS
    assert args["tools"][-1]["cache_control"] == {"type": "ephemeral"}
    # The newest two messages carry the tail markers.
    assert "cache_control" in args["messages"][-1]["content"][-1]
    assert "cache_control" in args["messages"][-2]["content"][-1]


def test_anthropic_chat_skips_message_markers_on_the_first_step():
    args = anthropic_wire.build_request("claude", _MESSAGES, _TOOLS, "chat", {"_cache_step": 1}, cache=True)
    assert _breakpoints(args) == 2
    for entry in args["messages"]:
        assert all("cache_control" not in block for block in entry["content"])


def test_anthropic_request_without_cache_is_the_legacy_shape():
    args = anthropic_wire.build_request("claude", _MESSAGES, _TOOLS, "chat", {}, cache=False)
    assert args["system"] == _head()
    assert _breakpoints(args) == 0


def test_anthropic_request_forbids_tools_without_dropping_them():
    args = anthropic_wire.build_request(
        "claude", _MESSAGES, _TOOLS, "chat", {"_tools_disabled": True}, cache=True
    )
    assert args["tool_choice"] == {"type": "none"}
    assert len(args["tools"]) == 2


def test_anthropic_tool_probe_still_wins():
    args = anthropic_wire.build_request(
        "claude", _MESSAGES, _TOOLS, "chat", {"_tool_probe": True, "_tools_disabled": True}, cache=True
    )
    assert args["tool_choice"] == {"type": "tool", "name": "mix_tool_probe"}


# --- OpenAI Responses ------------------------------------------------------


def _adapter(preset_id, kind="openai"):
    return Adapter({"id": "p1", "kind": kind, "preset_id": preset_id, "base_url": ""}, "key")


def test_openai_responses_sends_a_stable_prompt_cache_key():
    args = _adapter("openai")._responses_args("gpt-5", [{"role": "user", "content": "hi"}], [], "chat", {})
    # No conversation id (probe, memory job): the key must still be stable.
    assert args["prompt_cache_key"] == _adapter("openai").session_id
    with_session = _adapter("openai")._responses_args(
        "gpt-5", [{"role": "user", "content": "hi"}], [], "chat", {"_session_id": "conv-1"}
    )
    assert with_session["prompt_cache_key"] == "conv-1"


def test_gateway_responses_do_not_send_a_prompt_cache_key():
    adapter = Adapter(
        {
            "id": "p1",
            "kind": "compatible",
            "preset_id": "opencode-zen",
            "base_url": "https://opencode.ai/zen/v1",
        },
        "key",
    )
    args = adapter._responses_args("gpt-5", [{"role": "user", "content": "hi"}], [], "chat", {})
    assert "prompt_cache_key" not in args


def test_responses_forbids_tools_without_dropping_them():
    tools = [{"model_name": "search", "description": "search", "input_schema": {"type": "object"}}]
    args = _adapter("openai")._responses_args(
        "gpt-5", [{"role": "user", "content": "hi"}], tools, "chat", {"_tools_disabled": True}
    )
    assert args["tool_choice"] == "none"
    assert args["tools"]


def test_compatible_drops_tools_when_calls_are_forbidden():
    adapter = Adapter({"id": "p1", "kind": "compatible", "preset_id": "groq", "base_url": ""}, "key")
    tools = [{"model_name": "search", "description": "search", "input_schema": {"type": "object"}}]
    # A compatible endpoint may reject `tool_choice: none`, so the list itself
    # has to go; the limit still holds.
    assert "tools" not in adapter._compatible_args("model", [], tools, {"_tools_disabled": True})
    assert "tools" in adapter._compatible_args("model", [], tools, {})


def test_anthropic_limit_turn_drops_tools_under_extended_thinking():
    # Extended thinking rejects a forced tool_choice, so the list itself has to
    # go for that one turn rather than risking a 400.
    args = anthropic_wire.build_request(
        "claude",
        _MESSAGES,
        _TOOLS,
        "thinking",
        {
            "_tools_disabled": True,
            "_resolved_reasoning": {
                "policy": "required",
                "summary": True,
                "request": {"thinking": {"type": "enabled", "budget_tokens": 1024}},
            },
        },
        cache=True,
    )
    assert "tools" not in args
    assert "tool_choice" not in args


def test_first_agent_step_seeds_the_history_prefix():
    args = anthropic_wire.build_request("claude", _MESSAGES, _TOOLS, "agent", {"_cache_step": 1}, cache=True)
    assert "cache_control" in args["messages"][-1]["content"][-1]
    assert _breakpoints(args) <= prompt_cache.MAX_BREAKPOINTS


def test_anthropic_retry_does_not_duplicate_native_history():
    native = [{"type": "text", "text": "one"}]
    messages = [{"role": "user", "native": native}, {"role": "user", "content": "two"}]
    first = anthropic_wire.build_request("claude", messages, [], "chat", {}, cache=True)
    retry = anthropic_wire.build_request("claude", messages, [], "chat", {}, cache=False)
    assert len(native) == 1
    assert first["messages"] == retry["messages"]
    assert len(retry["messages"][0]["content"]) == 2


def test_thinking_blocks_do_not_receive_cache_markers():
    wire = [
        {"role": "user", "content": [{"type": "text", "text": "hello"}]},
        {"role": "assistant", "content": [{"type": "thinking", "thinking": "plan"}]},
    ]
    marked = prompt_cache.mark_messages(wire, cache=True, budget=1)
    assert "cache_control" in marked[0]["content"][0]
    assert "cache_control" not in marked[1]["content"][0]
