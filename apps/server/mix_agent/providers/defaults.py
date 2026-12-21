"""Provider defaults shared by the adapters (split out of adapters.py).

Kept separate so ``adapters.py`` stays within its architecture budget; all
names are re-exported from ``mix_agent.providers.adapters`` for compatibility.
"""

DEFAULT_URLS = {
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
    "gemini": "https://generativelanguage.googleapis.com",
    "openrouter": "https://openrouter.ai/api/v1",
    "ollama": "http://host.docker.internal:11434/v1",
    "lmstudio": "http://host.docker.internal:1234/v1",
    "compatible": "",
}
CAPABILITIES = ("chat", "tools", "vision", "reasoning", "structured_output")


# Default embedding model per provider kind (memory spec §5). A provider record
# may override it with ``embedding_model``. A kind with no entry — Anthropic
# above all — reports "unsupported" instead of guessing an id that will 404, so
# recall degrades to lexical ranking rather than failing the request.
EMBEDDING_DEFAULT_MODELS = {
    "openai": "text-embedding-3-small",
    "openrouter": "text-embedding-3-small",
    "ollama": "nomic-embed-text",
    "lmstudio": "text-embedding-nomic-embed-text-v1.5",
    "gemini": "text-embedding-004",
    "compatible": "text-embedding-3-small",
}
