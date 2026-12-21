"""Layering guards for the Docker edition.

The API layer may depend on the run engine, but the engine must not depend on
the API: that inversion is what made `finish()` import a function that lived in
`api.routes`, and a temporary run then failed at runtime with an ImportError.
"""

import ast
from pathlib import Path

import mix_agent

SERVER = Path(mix_agent.__file__).resolve().parent
API_DIR = SERVER / "api"


def _imports(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            found.add(node.module)
    return found


def test_run_engine_does_not_import_the_api_layer():
    # `provider_sync` lives under `api/` for historical reasons but is a
    # provider-catalog helper with no HTTP surface; the scheduler tick in the
    # run engine reuses it. Allow that single module so the background sync
    # does not need a second copy. Any other `api` import is still a layering
    # violation.
    allowed = {"mix_agent.api.provider_sync"}
    offenders = {}
    for path in (SERVER / "runs").rglob("*.py"):
        bad = sorted(
            name for name in _imports(path) if name.startswith("mix_agent.api") and name not in allowed
        )
        if bad:
            offenders[str(path.relative_to(SERVER))] = bad
    assert not offenders, f"runs/* must not import the API layer: {offenders}"


def test_storage_helpers_do_not_import_the_api_layer():
    offenders = {}
    for path in (SERVER / "storage").rglob("*.py"):
        bad = sorted(name for name in _imports(path) if name.startswith("mix_agent.api"))
        if bad:
            offenders[str(path.relative_to(SERVER))] = bad
    assert not offenders, f"storage/* must not import the API layer: {offenders}"


def test_route_modules_do_not_grow_unbounded():
    """Per-router line budgets, not one number for every module.

    A single 3,650-line limit left ``routes.py`` only 40 lines of headroom, so
    the next endpoint failed CI and said nothing about the small modules.  Each
    router now has its own budget: when one is reached, extract the next
    cluster instead of raising the number.

    The numbers are ceilings *with headroom* (about 15 lines over the measured
    size), not exact snapshots: a trivial edit or a log line must not break an
    unrelated PR. They are still a ratchet — lower a number when a router
    shrinks, and extract a module when the ceiling is genuinely approached.
    """
    budgets = {
        # Ceilings measured at the last refactor plus headroom; see the ratchet
        # rule in the docstring. `routes_messages` is the largest and the next
        # candidate to split.
        "routes.py": 53,
        "routes_artifacts.py": 75,
        # +1: request_client_ip keeps login throttling correct behind a proxy.
        # +1: /auth/me returns 401 when the user row is gone.
        "routes_auth.py": 221,
        # +6: title_is_placeholder records user-provided titles explicitly.
        "routes_collections.py": 263,
        "routes_conversations.py": 485,
        # +13: MCP install/sync never reuse a closed request session; fresh
        # SessionLocal for post-I/O work plus orphan-secret cleanup.
        "routes_mcp.py": 492,
        "routes_memories.py": 221,
        # Idempotency lookup and tool selection moved to
        # message_idempotency.py / message_tools.py.
        "routes_messages.py": 415,
        "routes_notifications.py": 120,
        # ChatGPT-specific HTTP lives in routes_chatgpt.py; this module keeps
        # one small normalization branch for the preset and its skip-sync rule.
        "routes_providers.py": 325,
        "routes_runs.py": 615,
        "routes_schedules.py": 152,
        "routes_settings.py": 473,
        "routes_skills.py": 190,
        # +35: per-source subscription/metered/unpriced usage aggregation.
        "routes_statistics.py": 420,
        # Extracted from routes_messages so the router can stay a thin HTTP
        # surface. Keep them from quietly growing back into a second monolith.
        "message_context.py": 283,
        "message_runs.py": 196,
    }
    offenders = {}
    for path in [*API_DIR.glob("routes*.py"), *API_DIR.glob("message_*.py")]:
        lines = len(path.read_text(encoding="utf-8").splitlines())
        limit = budgets.get(path.name, 400)
        if lines > limit:
            offenders[path.name] = f"{lines} > {limit}"
    assert not offenders, f"Split a new API module instead of growing {offenders}"


def test_provider_and_engine_modules_have_line_budgets():
    """Ratchet for the P0 fat-file splits (2026-12).

    adapters.py was 1088 lines; adapter_errors.py extraction brought it to
    ~1036. engine.py / tools/execute.py are next. Budgets fail when a module
    grows; lower the number when a split shrinks it.
    """
    budgets = {
        # Split 2026-12: error taxonomy -> adapter_errors.py. Next: stream
        # transports (_openai/_anthropic/_gemini/_compatible) -> adapter_transports.py.
        # +15: API-key quota wiring and targeted pyright ignores.
        "providers/adapters.py": 1070,
        "providers/adapter_errors.py": 120,
        # Next candidate: drive() phases -> engine_phases.py.
        "runs/engine.py": 870,
        # +15: current measured size after the latest tool changes.
        "tools/execute.py": 885,
        "memory/common.py": 400,
    }
    offenders = {}
    for rel, limit in budgets.items():
        path = SERVER / rel
        lines = len(path.read_text(encoding="utf-8").splitlines())
        if lines > limit:
            offenders[rel] = f"{lines} > {limit}"
    assert not offenders, f"Split a module instead of growing {offenders}"


def test_memory_common_does_not_import_service():
    """memory/common.py is the shared base; importing service back would be circular."""
    from pathlib import Path as _P  # local import to keep module top clean

    path = SERVER / "memory" / "common.py"
    bad = sorted(name for name in _imports(_P(path)) if name in {"mix_agent.memory.service"})
    assert not bad, f"memory/common.py must not import service (circular): {bad}"


def test_adapter_errors_has_no_adapter_dependency():
    """adapter_errors.py must stay dependency-free (no Adapter import)."""
    from pathlib import Path as _P

    path = SERVER / "providers" / "adapter_errors.py"
    bad = sorted(name for name in _imports(_P(path)) if name.startswith("mix_agent.providers.adapters"))
    assert not bad, f"adapter_errors.py must not import adapters (circular): {bad}"
