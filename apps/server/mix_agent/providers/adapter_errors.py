"""Provider error taxonomy (extracted from adapters.py).

Split 2026-12 to keep `adapters.py` (1088 lines) manageable: error classes and
retry/context-limit predicates are pure functions with no Adapter dependency.
`adapters.py` re-exports these names so existing
`from mix_agent.providers.adapters import is_retryable_provider_error` keeps working.
"""

from __future__ import annotations

import httpx
from mix_agent.providers.model_roles import chat_capability


class EmbeddingNotSupported(RuntimeError):
    """This provider cannot embed; callers must fall back to lexical ranking."""


class ProviderConfigurationError(ValueError):
    pass


class ProviderContextLimitError(RuntimeError):
    """A provider explicitly rejected the request for exceeding its context limit."""


class ProviderIncompleteResponseError(RuntimeError):
    """The provider stream ended before returning its final response."""


def is_retryable_provider_error(exc):
    """Return whether a provider failure is safe to retry on another model."""
    if isinstance(exc, ProviderIncompleteResponseError) or is_context_limit_error(exc):
        return True
    if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code in {408, 425, 429, 500, 502, 503, 504}
    return False


def is_nvidia_nim_function_not_found(provider, exc):
    """Identify NVIDIA's catalog-visible but unavailable hosted-model response."""
    if provider.get("preset_id") != "nvidia-nim":
        return False
    response = getattr(exc, "response", None)
    status_code = getattr(response, "status_code", None) or getattr(exc, "status_code", None)
    if status_code != 404:
        return False
    details = " ".join(
        str(value) for value in (exc, getattr(exc, "body", ""), getattr(response, "text", "")) if value
    ).casefold()
    return "function" in details and "not found" in details


def is_nvidia_nim_chat_incompatible(provider, model_id, exc):
    """Identify a known NIM special-purpose model rejected by chat completions."""
    if provider.get("preset_id") != "nvidia-nim" or chat_capability("nvidia", model_id) is not False:
        return False
    response = getattr(exc, "response", None)
    status_code = getattr(response, "status_code", None) or getattr(exc, "status_code", None)
    return status_code == 400


def anthropic_base_url(url):
    """Base URL for the Anthropic SDK, which appends ``/v1/messages`` itself."""
    return url.rstrip("/").removesuffix("/v1")


def is_context_limit_error(exc):
    if isinstance(exc, ProviderContextLimitError):
        return True
    text = " ".join(str(value) for value in (exc, getattr(exc, "body", ""))).lower()
    return any(
        marker in text
        for marker in (
            "context length",
            "context window",
            "context limit",
            "maximum context",
            "too many tokens",
            "input is too long",
            "prompt is too long",
        )
    )
