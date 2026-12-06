"""Unit tests for the P0 splits (Docker-free, no DB).

Covers the pure functions extracted or touched in 2026-12:
- providers/adapter_errors.py predicates,
- memory/common.py number/clamp,
- memory/views.py render_compact dict/row branches.
"""

from mix_agent.memory.common import clamp, number
from mix_agent.memory.views import render_compact
from mix_agent.providers.adapter_errors import (
    ProviderContextLimitError,
    is_context_limit_error,
    is_nvidia_nim_chat_incompatible,
    is_nvidia_nim_function_not_found,
    is_retryable_provider_error,
)


def test_number_returns_default_on_junk_and_none_when_asked():
    assert number("junk") == 0.0
    assert number("junk", None) is None
    assert number(None, None) is None
    assert number(0.7) == 0.7
    assert clamp(9.9) == 1.0
    assert clamp(-1.0) == 0.0


def test_render_compact_accepts_dict_and_row_shapes():
    assert render_compact({"id": "a", "content": "hello world"})["id"] == "a"

    class _Row:
        id = "r1"
        content = ""
        data = {"content": "from-data"}

    assert render_compact(_Row())["content"] == "from-data"


def test_provider_error_predicates():
    assert is_context_limit_error(ProviderContextLimitError("x"))
    assert is_context_limit_error(ValueError("maximum context length exceeded"))
    assert not is_context_limit_error(ValueError("plain 500"))

    import httpx

    req = httpx.Request("GET", "https://example.com")
    resp = httpx.Response(429, request=req)
    assert is_retryable_provider_error(httpx.HTTPStatusError("r", request=req, response=resp))
    assert not is_retryable_provider_error(ValueError("nope"))

    nim = {"preset_id": "nvidia-nim"}
    err404 = type(
        "E",
        (),
        {
            "response": type("R", (), {"status_code": 404, "text": "function not found"})(),
            "body": "",
            "status_code": None,
        },
    )()
    assert is_nvidia_nim_function_not_found(nim, err404)
    assert not is_nvidia_nim_function_not_found({"preset_id": "openai"}, err404)
    # Known special-purpose model rejected by chat completions (400).
    assert is_nvidia_nim_chat_incompatible(
        nim, "nvidia/nv-embed", type("E", (), {"response": None, "status_code": 400})()
    )
