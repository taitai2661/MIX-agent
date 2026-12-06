#!/usr/bin/env python3
"""Cross-edition contract check for the unofficial ChatGPT / Codex integration.

Desktop (Rust) and Docker (Python) each implement the same private Codex
backend independently.  The canonical values live in
``packages/tool_contracts/chatgpt.json``; both editions have to match it or one
of them will silently start failing (or, worse, send credentials to the wrong
host) when the other is updated.

This script fails when:

  * an OAuth / transport constant differs from the contract or between editions
  * the token refresh skew, quota cache TTL or device-login TTL drift
  * the device poll floor drifts
  * the quota window thresholds or hour rounding drift: the short id is `5h`
    for under 6h, longer windows round hours half-up, and Python's banker's
    `round()` is rejected because it disagrees with Rust's formula
  * the OAuth refresh classification drifts (codes, statuses, body markers)
  * the `codex.rate_limits` SSE event disappears from either edition

Usage::

    python3 scripts/check-chatgpt-parity.py
"""

from __future__ import annotations

import ast
import json
import re

from _contract import ROOT, checker

fail, read = checker("chatgpt-parity")
CONTRACT = ROOT / "packages/tool_contracts/chatgpt.json"
RUST_CHATGPT = ROOT / "apps/desktop/providers/src/chatgpt.rs"
RUST_AUTH = ROOT / "apps/desktop/providers/src/chatgpt/auth.rs"
RUST_QUOTA = ROOT / "apps/desktop/providers/src/chatgpt/quota.rs"
RUST_RESPONSES = ROOT / "apps/desktop/providers/src/chatgpt/responses.rs"
RUST_COMMANDS = ROOT / "apps/desktop/app/src/commands/chatgpt.rs"
PY_CONFIG = ROOT / "apps/server/mix_agent/providers/chatgpt_config.py"
PY_CHATGPT = ROOT / "apps/server/mix_agent/providers/chatgpt.py"
PY_ADAPTERS = ROOT / "apps/server/mix_agent/providers/adapters.py"

# Contract key -> (Rust constant name, Python constant name).
STRING_CONSTS = {
    "AUTH_ISSUER": ("AUTH_ISSUER", "AUTH_ISSUER"),
    "CLIENT_ID": ("CLIENT_ID", "CLIENT_ID"),
    "BASE_URL": ("BASE_URL", "CHATGPT_BASE_URL"),
    "USAGE_URL": ("USAGE_URL", "CHATGPT_USAGE_URL"),
    "DEVICE_VERIFICATION_URL": ("DEVICE_VERIFICATION_URL", "DEVICE_VERIFICATION_URL"),
    "DEVICE_REDIRECT_URI": ("DEVICE_REDIRECT_URI", "DEVICE_REDIRECT_URI"),
    "CODEX_CLIENT_VERSION": ("CODEX_CLIENT_VERSION", "CODEX_CLIENT_VERSION"),
    "ORIGINATOR_ENV": ("ORIGINATOR_ENV", "ORIGINATOR_ENV"),
}

INT_CONSTS = {
    "REFRESH_SKEW_SECONDS": ("REFRESH_SKEW_SECONDS", "REFRESH_SKEW_SECONDS"),
    "QUOTA_TTL_SECONDS": ("QUOTA_TTL_SECONDS", "QUOTA_TTL_SECONDS"),
}

RUST_CONST = re.compile(r"(?:pub\s+)?const\s+([A-Z0-9_]+)\s*:\s*[^=]+=\s*([^;]+);")
PY_CONST = re.compile(r"^([A-Z][A-Z0-9_]*)\s*=\s*(.+)$", re.M)


def load_contract() -> dict:
    try:
        contract = json.loads(CONTRACT.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        fail(f"cannot load {CONTRACT.relative_to(ROOT)}: {exc}")
    if not isinstance(contract, dict) or contract.get("version") != 1:
        fail("unsupported chatgpt contract version (expected 1)")
    return contract


def rust_consts() -> dict[str, str]:
    return {name: value.strip() for name, value in RUST_CONST.findall(read(RUST_CHATGPT))}


def py_consts() -> dict[str, str]:
    return {name: value.strip().rstrip(",") for name, value in PY_CONST.findall(read(PY_CONFIG))}


def unquote(value: str) -> str:
    match = re.fullmatch(r'["\'](.*)["\']', value, re.S)
    return match.group(1) if match else value


def py_string(name: str, py: dict[str, str]) -> str:
    """Resolve a plain or f-string constant from the Python config."""
    value = py[name].strip()
    if value.startswith(('f"', "f'")):
        value = value[1:]

        def substitute(match: re.Match[str]) -> str:
            ref = match.group(1)
            if ref not in py:
                fail(f"cannot resolve Python f-string reference {ref}")
            return py_string(ref, py)

        value = re.sub(r"\{([A-Z0-9_]+)\}", substitute, value)
    return unquote(value)


def arithmetic_int(expression: str) -> int:
    """Evaluate integer arithmetic from repo sources without ``eval``.

    Only integer literals, ``+ - * //`` and unary ``+ -`` are accepted; names,
    calls, attributes and every other Python construct are rejected.
    """
    try:
        node = ast.parse(expression, mode="eval").body
    except (SyntaxError, ValueError) as exc:
        raise ValueError(f"invalid arithmetic expression {expression!r}") from exc

    def visit(item: ast.AST) -> int:
        if isinstance(item, ast.Constant) and type(item.value) is int:
            return item.value
        if isinstance(item, ast.BinOp) and isinstance(item.op, (ast.Add, ast.Sub, ast.Mult, ast.FloorDiv)):
            left, right = visit(item.left), visit(item.right)
            if isinstance(item.op, ast.Add):
                return left + right
            if isinstance(item.op, ast.Sub):
                return left - right
            if isinstance(item.op, ast.Mult):
                return left * right
            return left // right
        if isinstance(item, ast.UnaryOp) and isinstance(item.op, (ast.UAdd, ast.USub)):
            operand = visit(item.operand)
            return operand if isinstance(item.op, ast.UAdd) else -operand
        raise ValueError(f"disallowed expression node: {type(item).__name__}")

    return visit(node)


def eval_int(value: str) -> int:
    expression = value.replace("_", "")
    expression = re.sub(r"^Duration::from_secs\((.+)\)$", r"\1", expression)
    try:
        return arithmetic_int(expression)
    except Exception:  # noqa: BLE001 - any unparseable constant is a drift failure
        fail(f"cannot evaluate integer constant {value!r}")


def expect(key: str, edition: str, actual, expected) -> None:
    if actual != expected:
        fail(f"{key} drift: {edition}={actual!r} contract={expected!r}")


def check_constants(contract: dict) -> None:
    constants = contract["constants"]
    rust = rust_consts()
    py = py_consts()
    for key, (rust_name, py_name) in STRING_CONSTS.items():
        if rust_name not in rust:
            fail(f"missing Rust constant {rust_name}")
        if py_name not in py:
            fail(f"missing Python constant {py_name}")
        rust_value = unquote(rust[rust_name])
        py_value = py_string(py_name, py)
        expect(key, "Rust", rust_value, constants[key])
        expect(key, "Python", py_value, constants[key])
    for key, (rust_name, py_name) in INT_CONSTS.items():
        if rust_name not in rust:
            fail(f"missing Rust constant {rust_name}")
        if py_name not in py:
            fail(f"missing Python constant {py_name}")
        expect(key, "Rust", eval_int(rust[rust_name]), constants[key])
        expect(key, "Python", eval_int(py[py_name]), constants[key])

    # The originator default is a function return, not a named constant.
    rust_originator = re.search(r'unwrap_or_else\(\|\|\s*"([^"]+)"', read(RUST_AUTH))
    if rust_originator is None:
        fail("cannot find the Rust originator default in auth.rs")
    expect("ORIGINATOR", "Rust", rust_originator.group(1), constants["ORIGINATOR"])
    expect("ORIGINATOR", "Python", py_string("ORIGINATOR", py), constants["ORIGINATOR"])


def check_login_ttl(contract: dict) -> None:
    constants = contract["constants"]
    py = py_consts()
    rust_commands = {name: value.strip() for name, value in RUST_CONST.findall(read(RUST_COMMANDS))}
    if "LOGIN_TTL_SECONDS" not in rust_commands:
        fail("missing Rust LOGIN_TTL_SECONDS in commands/chatgpt.rs")
    if "DEVICE_TTL_SECONDS" not in py:
        fail("missing Python DEVICE_TTL_SECONDS")
    expect(
        "DEVICE_TTL_SECONDS",
        "Rust",
        eval_int(rust_commands["LOGIN_TTL_SECONDS"]),
        constants["DEVICE_TTL_SECONDS"],
    )
    expect(
        "DEVICE_TTL_SECONDS", "Python", eval_int(py["DEVICE_TTL_SECONDS"]), constants["DEVICE_TTL_SECONDS"]
    )

    # The first `.max(N)` in auth.rs is `v.max(0.0)` in JWT parsing (not even
    # digits) and other `.max` calls can be added anywhere. Read the floor from
    # the one statement that implements it: device_interval's `match ... .max(N)`.
    interval = re.search(r"fn\s+device_interval\b[^{]*\{(.*?)\n\}", read(RUST_AUTH), re.S)
    floor = re.search(r"\.max\(\s*(\d+)\s*\)", interval.group(1)) if interval else None
    if not floor:
        fail("cannot find the Rust device poll floor (device_interval .max(N))")
    if "LOGIN_POLL_FLOOR_SECONDS" not in py:
        fail("missing Python LOGIN_POLL_FLOOR_SECONDS")
    expect("LOGIN_POLL_FLOOR_SECONDS", "Rust", int(floor.group(1)), constants["LOGIN_POLL_FLOOR_SECONDS"])
    expect(
        "LOGIN_POLL_FLOOR_SECONDS",
        "Python",
        eval_int(py["LOGIN_POLL_FLOOR_SECONDS"]),
        constants["LOGIN_POLL_FLOOR_SECONDS"],
    )


def window_thresholds(source: str, label: str) -> tuple[str, int, int]:
    short = re.search(r"seconds\s*(<=|<)\s*(\d+)\s*\*\s*3600", source)
    long = re.search(r"seconds\s*(>=|>)\s*(\d+)\s*\*\s*86400", source)
    if not short or not long:
        fail(f"cannot find quota window thresholds in {label}")
    return short.group(1), int(short.group(2)), int(long.group(2))


def check_windows(contract: dict) -> None:
    window = contract["quota_window"]
    rust = window_thresholds(read(RUST_QUOTA), "quota.rs")
    py = window_thresholds(read(PY_CHATGPT), "chatgpt.py")
    expected = (
        window["short"]["operator"],
        window["short"]["multiplier"],
        window["long"]["multiplier"],
    )
    expect("quota window thresholds", "Rust", rust, expected)
    expect("quota window thresholds", "Python", py, expected)
    long_rust = re.search(r"seconds\s*(>=|>)\s*\d+\s*\*\s*86400", read(RUST_QUOTA))
    long_py = re.search(r"seconds\s*(>=|>)\s*\d+\s*\*\s*86400", read(PY_CHATGPT))
    if (
        not long_rust
        or not long_py
        or long_rust.group(1) != window["long"]["operator"]
        or long_py.group(1) != window["long"]["operator"]
    ):
        fail("quota long-window operator drift")

    # Half-up rounding must be identical. Python's round() is banker's rounding.
    rust_fn = re.search(r"fn\s+window_id\b[^{]*\{(.*?)\n\}", read(RUST_QUOTA), re.S)
    py_fn = re.search(r"def\s+_window_id\b[^\n]*\n(.*?)(?=\n\ndef\s|\Z)", read(PY_CHATGPT), re.S)
    rust_round = re.search(r"seconds\s*\+\s*(\d+)\)\s*/\s*(\d+)", rust_fn.group(1)) if rust_fn else None
    py_round = re.search(r"\(seconds\s*\+\s*(\d+)\)\s*//\s*(\d+)", py_fn.group(1)) if py_fn else None
    if not rust_round or not py_round:
        fail("cannot find the hour-rounding formula in both editions")
    expected_round = (window["rounding_offset_seconds"], window["rounding_divisor_seconds"])
    expect(
        "quota hour rounding", "Rust", (int(rust_round.group(1)), int(rust_round.group(2))), expected_round
    )
    expect("quota hour rounding", "Python", (int(py_round.group(1)), int(py_round.group(2))), expected_round)
    if re.search(r"round\(\s*seconds\s*/\s*3600", read(PY_CHATGPT)):
        fail("Python still uses banker's round() for quota window ids")


def check_refresh(contract: dict) -> None:
    refresh = contract["refresh"]
    py_source = read(PY_CHATGPT)
    rust_source = read(RUST_AUTH)
    match = re.search(r"code in\s*\{([^}]*)\}", py_source, re.S)
    if match is None or "refresh_token_invalidated" not in match.group(1):
        fail("cannot find the Python refresh-token error set")
    # Only the error-set block defines the classification; other refresh codes
    # elsewhere in the file (log messages, unrelated error names) are not part
    # of the contract being compared with Rust.
    codes = set(re.findall(r'"(refresh_token_[a-z_]+|invalid_grant)"', match.group(1)))
    expect("refresh error codes", "Python", codes, set(refresh["codes"]))
    missing = sorted(code for code in refresh["codes"] if code not in rust_source)
    if missing:
        fail(f"Rust refresh classification is missing: {', '.join(missing)}")
    for status in refresh["permanent_statuses"]:
        if str(status) not in rust_source or str(status) not in py_source:
            fail(f"refresh permanent status {status} is missing from an edition")
    for marker in refresh["body_markers"]:
        if f'body.contains("{marker}")' not in rust_source:
            fail(f"Rust refresh classification is missing body marker {marker}")
        if marker not in py_source or "marker in detail_text" not in py_source:
            fail(f"Python refresh classification is missing body marker {marker}")


def check_sse(contract: dict) -> None:
    event = contract["sse_event"]
    rust = read(RUST_RESPONSES) + read(RUST_QUOTA)
    py = read(PY_ADAPTERS) + read(PY_CHATGPT)
    if event not in rust:
        fail(f"Rust edition is missing the {event} SSE event")
    if event not in py:
        fail(f"Python edition is missing the {event} SSE event")


def main() -> None:
    contract = load_contract()
    check_constants(contract)
    check_login_ttl(contract)
    check_windows(contract)
    check_refresh(contract)
    check_sse(contract)
    print(f"chatgpt-parity: ok (contract v{contract['version']})")


if __name__ == "__main__":
    main()
