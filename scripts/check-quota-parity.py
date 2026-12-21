#!/usr/bin/env python3
"""Cross-edition contract check for API-key provider usage quotas.

OpenCode Go/Zen and OpenRouter expose usage windows that both editions read
with an API key. The two implementations must agree on which presets are
supported, cache identity/lifetimes, the normalized window ids and constants,
and the classified error codes/statuses the UI translates.

Usage::

    python3 scripts/check-quota-parity.py
"""

from __future__ import annotations

import ast
import json
import re

from _contract import ROOT, checker

fail, read = checker("quota-parity")
PY_QUOTA = ROOT / "apps/server/mix_agent/providers/quota.py"
RUST_QUOTA = ROOT / "apps/desktop/providers/src/quota.rs"
PY_ERRORS = ROOT / "apps/server/mix_agent/api/error_codes.py"
PY_ROUTES = ROOT / "apps/server/mix_agent/api/routes_chatgpt.py"
WEB_ERRORS = ROOT / "apps/web/src/app/errorCodes.ts"
DESKTOP_ERRORS = ROOT / "apps/desktop/ui/src/lib/localErrors.ts"
DESKTOP_EN = ROOT / "apps/desktop/ui/src/lib/i18n/en.ts"
SHARED_EN = ROOT / "packages/i18n/en.shared.json"


def py_presets() -> set[str]:
    tree = ast.parse(read(PY_QUOTA))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "KEY_PRESETS":
                    call = node.value
                    if not isinstance(call, ast.Call) or not call.args:
                        fail("Python KEY_PRESETS is not a frozenset/set literal")
                    value = ast.literal_eval(call.args[0])
                    return set(value)
    fail("cannot find KEY_PRESETS in Python quota module")


def rust_presets() -> set[str]:
    source = read(RUST_QUOTA)
    match = re.search(r"pub fn is_key_preset\(preset: &str\) -> bool \{(.*?)\n\}", source, re.S)
    if match is None:
        fail("cannot find is_key_preset in Rust quota module")
    return set(re.findall(r'"([a-z-]+)"', match.group(1)))


def int_const(source: str, pattern: str, label: str) -> int:
    match = re.search(pattern, source, re.M)
    if match is None:
        fail(f"cannot find {label}")
    return int(match.group(1))


def py_number_const(source: str, name: str) -> float:
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == name:
                    value = ast.literal_eval(node.value)
                    if not isinstance(value, (int, float)) or isinstance(value, bool):
                        fail(f"Python {name} is not numeric")
                    return float(value)
    fail(f"cannot find Python {name}")


def rust_number_const(source: str, names: tuple[str, ...], label: str) -> float:
    for name in names:
        match = re.search(
            rf"^(?:pub\s+)?const\s+{name}\s*:\s*[^=]+=\s*([0-9_]+(?:\.[0-9_]+)?)\s*;",
            source,
            re.M,
        )
        if match is not None:
            return float(match.group(1).replace("_", ""))
    fail(f"cannot find Rust {label} (tried {', '.join(names)})")


def rust_fn_body(source: str, name: str):
    match = re.search(rf"^(?:pub\s+)?(?:async\s+)?fn\s+{name}\b.*?\n\}}", source, re.M | re.S)
    if match is None:
        fail(f"cannot find Rust function {name}")
    return match.group(0)


def py_assign_literal(source: str, name: str):
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == name:
                    return ast.literal_eval(node.value)
    fail(f"cannot find Python {name}")


def py_fn(source: str, name: str) -> str:
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == name:
            return ast.unparse(node)
    fail(f"cannot find Python function {name}")


def check_constants(py_source: str, rust_source: str) -> tuple[int, int]:
    py_ttl = int(py_number_const(py_source, "QUOTA_CACHE_TTL_SECONDS"))
    # Accept the legacy Rust names so the check works during the rename, but
    # still fail whenever the values drift.
    rust_ttl = int(
        rust_number_const(
            rust_source,
            ("QUOTA_CACHE_TTL_SECONDS", "QUOTA_TTL_SECONDS"),
            "cache TTL constant",
        )
    )
    if py_ttl != rust_ttl:
        fail(f"QUOTA_CACHE_TTL_SECONDS drift: Python={py_ttl} Rust={rust_ttl}")

    py_max_age = int(py_number_const(py_source, "QUOTA_CACHE_MAX_AGE_SECS"))
    rust_max_age = int(
        rust_number_const(
            rust_source,
            ("QUOTA_CACHE_MAX_AGE_SECS", "CACHE_MAX_AGE_SECS"),
            "cache max-age constant",
        )
    )
    if py_max_age != rust_max_age:
        fail(f"QUOTA_CACHE_MAX_AGE_SECS drift: Python={py_max_age} Rust={rust_max_age}")

    py_negative = int(py_number_const(py_source, "QUOTA_NEGATIVE_TTL_SECONDS"))
    if py_negative <= 0:
        fail("Python QUOTA_NEGATIVE_TTL_SECONDS must be positive")
    rust_negative = re.search(
        r"^(?:pub\s+)?const\s+([A-Z0-9_]*NEGATIVE[A-Z0-9_]*)\s*:\s*[^=]+=\s*([0-9_]+)\s*;",
        rust_source,
        re.M,
    )
    if rust_negative is None:
        fail("Rust is missing the QUOTA_NEGATIVE_TTL_SECONDS negative-cache constant")
    rust_negative_ttl = int(rust_negative.group(2).replace("_", ""))
    if rust_negative_ttl != py_negative:
        fail(f"QUOTA_NEGATIVE_TTL_SECONDS drift: Python={py_negative} Rust={rust_negative_ttl}")
    return py_ttl, py_max_age


def check_cache_keys(py_source: str, rust_source: str) -> None:
    tree = ast.parse(py_source)
    key_fields = None
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == "_CacheKey":
            key_fields = {
                item.target.id
                for item in node.body
                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name)
            }
    if key_fields is None:
        fail("cannot find Python _CacheKey structure")
    expected_fields = {"preset_id", "provider_id", "base_url", "key_digest"}
    if not expected_fields <= key_fields:
        fail(f"Python cache key missing fields: {sorted(expected_fields - key_fields)}")
    if "key" in key_fields:
        fail("Python cache key must store a digest, not the raw API key")

    py_cache_fn = py_fn(py_source, "_cache_key")
    for required in ("sha256", "hexdigest", "key", "base_url", "provider_id", "preset_id"):
        if required not in py_cache_fn:
            fail(f"Python _cache_key does not reference {required}")
    if "key_digest" not in py_cache_fn:
        fail("Python _cache_key does not populate key_digest")

    rust_struct = re.search(r"struct\s+CacheKey\s*\{(.*?)\n\}", rust_source, re.S)
    if rust_struct is None:
        fail("cannot find Rust CacheKey structure")
    for field in ("preset_id", "provider_id", "base_url", "key_hash"):
        if not re.search(rf"\b{field}\s*:", rust_struct.group(1)):
            fail(f"Rust CacheKey is missing {field}")
    rust_cache_fn = rust_fn_body(rust_source, "cache_key")
    for required in ("preset_id", "provider_id", "base_url", "key_hash"):
        if required not in rust_cache_fn:
            fail(f"Rust cache_key does not reference {required}")
    if "hash" not in rust_source.lower():
        fail("Rust cache key does not hash the API key")


def check_normalization(py_source: str, rust_source: str) -> None:
    py_windows = set(py_assign_literal(py_source, "_OPENCODE_WINDOWS")) | set(
        py_assign_literal(py_source, "_OPENROUTER_WINDOWS")
    )
    rust_windows = {
        (period, window_id, int(minutes), int(seconds))
        for period, window_id, minutes, seconds in re.findall(
            r'\("([a-z_]+)",\s*"([a-z_]+)",\s*(\d+)(?:u64)?,\s*(\d+)(?:u64)?\)',
            rust_source,
        )
    }
    if py_windows != rust_windows:
        fail(f"quota window constants drift: Python={sorted(py_windows)} Rust={sorted(rust_windows)}")

    py_normalize_fn = py_fn(py_source, "normalize_opencode")
    if "if not windows" not in py_normalize_fn or not re.search(
        r"QuotaError\(['\"]quota_failed['\"]", py_normalize_fn
    ):
        fail("Python normalize_opencode must reject an empty window payload")
    rust_inner = rust_fn_body(rust_source, "fetch_key_quota_inner")
    if not re.search(
        r'if\s+snapshot\.windows\.is_empty\(\)\s*\{\s*return\s+Err\(QuotaFailure\("quota_failed"\)\)',
        rust_inner,
        re.S,
    ):
        fail("Rust fetch_key_quota_inner must reject an empty window payload")

    py_number_fn = py_fn(py_source, "_number")
    if "isfinite" not in py_number_fn:
        fail("Python _number must reject non-finite values")
    rust_number_fn = rust_fn_body(rust_source, "number")
    if "is_finite" not in rust_number_fn:
        fail("Rust number must reject non-finite string values")

    py_reset_fn = py_fn(py_source, "_reset_seconds")
    if "max(0.0" not in py_reset_fn or "isfinite" not in py_reset_fn:
        fail("Python _reset_seconds must clamp negative/non-finite values")
    rust_reset_fn = rust_fn_body(rust_source, "reset_seconds")
    if ".max(0.0)" not in rust_reset_fn or ".max(0)" not in rust_reset_fn:
        fail("Rust reset_seconds must clamp negative values")


def _error_mapping_regex(source: str) -> dict[str, tuple[int, str]]:
    """Fallback parser for interpreters that cannot parse ``match`` syntax."""
    match = re.search(r"^def _key_quota_http_error\b(.*?)(?=^def |\Z)", source, re.M | re.S)
    if match is None:
        fail("cannot find _key_quota_http_error in routes_chatgpt.py")
    mapping: dict[str, tuple[int, str]] = {}
    for case in re.finditer(r'case\s+"([^"]+)"\s*:(.*?)(?=\n\s*case\s+|\Z)', match.group(1), re.S):
        api = re.search(r'APIError\(\s*(\d+)\s*,\s*"([^"]+)"', case.group(2))
        if api is not None:
            mapping[case.group(1)] = (int(api.group(1)), api.group(2))
    return mapping


def check_error_mapping() -> None:
    source = read(PY_ROUTES)
    try:
        tree = ast.parse(source)
    except SyntaxError:
        mapping = _error_mapping_regex(source)
    else:
        route_fn = None
        for node in tree.body:
            if isinstance(node, ast.FunctionDef) and node.name == "_key_quota_http_error":
                route_fn = node
        if route_fn is None:
            fail("cannot find _key_quota_http_error in routes_chatgpt.py")

        mapping = {}
        for node in ast.walk(route_fn):
            if not isinstance(node, ast.Match):
                continue
            for case in node.cases:
                pattern = case.pattern
                if not isinstance(pattern, ast.MatchValue) or not (
                    isinstance(pattern.value, ast.Constant) and isinstance(pattern.value.value, str)
                ):
                    continue
                code = pattern.value.value
                for statement in case.body:
                    for call in ast.walk(statement):
                        if not (
                            isinstance(call, ast.Call)
                            and isinstance(call.func, ast.Name)
                            and call.func.id == "APIError"
                            and len(call.args) >= 2
                        ):
                            continue
                        status = call.args[0]
                        api_code = call.args[1]
                        if (
                            isinstance(status, ast.Constant)
                            and isinstance(status.value, int)
                            and isinstance(api_code, ast.Constant)
                            and isinstance(api_code.value, str)
                        ):
                            mapping[code] = (status.value, api_code.value)
    expected = {
        "quota_auth_failed": (403, "provider.quota_auth_failed"),
        "quota_rate_limited": (429, "provider.quota_rate_limited"),
        "quota_unavailable": (422, "provider.quota_unavailable"),
        "quota_failed": (502, "provider.quota_failed"),
    }
    if mapping != expected:
        fail(f"quota error -> HTTP status mapping drift: {mapping}")
    if mapping["quota_auth_failed"][0] == 401:
        fail("quota_auth_failed must not return HTTP 401 (web session-expiry contract)")


def main() -> None:
    py = py_presets()
    rust = rust_presets()
    expected_presets = {"opencode-go", "opencode-zen", "openrouter"}
    if py != expected_presets:
        fail(f"Python KEY_PRESETS drift: {sorted(py)}")
    if rust != expected_presets:
        fail(f"Rust is_key_preset drift: {sorted(rust)}")

    py_source = read(PY_QUOTA)
    rust_source = read(RUST_QUOTA)
    py_ttl, py_max_age = check_constants(py_source, rust_source)
    check_cache_keys(py_source, rust_source)
    check_normalization(py_source, rust_source)
    check_error_mapping()

    for window_id in ("rolling", "weekly", "monthly", "daily", "key"):
        if f'"{window_id}"' not in py_source:
            fail(f"Python quota windows are missing {window_id}")
        if f'"{window_id}"' not in rust_source:
            fail(f"Rust quota windows are missing {window_id}")

    # Error codes: the server emits provider.quota_* and the Desktop local
    # error layer emits quota_*. Both UIs need English text for them.
    error_tree = ast.parse(read(PY_ERRORS))
    codes = None
    for node in error_tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "ERROR_CODES":
                codes = ast.literal_eval(node.value)
    if not isinstance(codes, dict):
        fail("cannot read ERROR_CODES")
    quota_codes = {code for code in codes.values() if code.startswith("provider.quota_")}
    expected_codes = {
        "provider.quota_failed",
        "provider.quota_unavailable",
        "provider.quota_auth_failed",
        "provider.quota_rate_limited",
    }
    if quota_codes != expected_codes:
        fail(f"server quota error codes drift: {sorted(quota_codes)}")
    web_errors = read(WEB_ERRORS)
    for code in sorted(expected_codes):
        if f'"{code}"' not in web_errors:
            fail(f"web errorCodes.ts is missing {code}")

    desktop_errors = read(DESKTOP_ERRORS)
    for code in ("quota_auth_failed", "quota_rate_limited", "quota_unavailable", "quota_failed"):
        if f"{code}:" not in desktop_errors:
            fail(f"desktop localErrors.ts is missing {code}")
    desktop_en = read(DESKTOP_EN)
    for phrase in (
        "Update the API key to read usage for this provider.",
        "The usage request was rate limited. Please try again shortly.",
        "Usage is not available for this provider.",
        "Could not read the usage data.",
    ):
        if phrase not in desktop_en:
            fail(f"desktop en.ts is missing translation: {phrase}")

    shared = json.loads(read(SHARED_EN))
    for key in ("ローリング枠", "月次枠", "日次枠", "キー上限", "この期間の使用額"):
        if key not in shared:
            fail(f"shared i18n table is missing {key}")

    print(f"quota-parity: ok (presets={sorted(py)}, ttl={py_ttl}s, max_age={py_max_age}s)")


if __name__ == "__main__":
    main()
