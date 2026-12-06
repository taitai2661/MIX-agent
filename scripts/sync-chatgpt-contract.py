#!/usr/bin/env python3
"""Regenerate the Codex client version from the canonical ChatGPT contract.

The Codex backend filters its ``/models`` response by ``client_version``. A
stale version returns an empty catalogue, so this value used to be edited in
three files by hand. ``packages/tool_contracts/chatgpt.json`` is now the single
source of truth: update it there, then run this script (or CI with ``--check``)
to keep the Docker (Python) and Desktop (Rust) constants in sync.

Usage::

    python3 scripts/sync-chatgpt-contract.py          # regenerate both editions
    python3 scripts/sync-chatgpt-contract.py --check  # fail when they are stale
"""

from __future__ import annotations

import argparse
import json
import re
import sys

from _contract import ROOT

CONTRACT = ROOT / "packages/tool_contracts/chatgpt.json"
PY_CONFIG = ROOT / "apps/server/mix_agent/providers/chatgpt_config.py"
RUST_CHATGPT = ROOT / "apps/desktop/providers/src/chatgpt.rs"

# Matches both `CODEX_CLIENT_VERSION = "..."` (Python) and
# `pub const CODEX_CLIENT_VERSION: &str = "..."` (Rust).
CONSTANT = re.compile(
    r"(?P<prefix>^(?:pub\s+)?(?:const\s+)?CODEX_CLIENT_VERSION\s*(?::[^=]+)?=\s*)"
    r'(?P<quote>["\'])(?P<value>[^"\']+)(?P=quote)',
    re.M,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="exit non-zero when an edition disagrees with the contract",
    )
    args = parser.parse_args()

    contract = json.loads(CONTRACT.read_text(encoding="utf-8"))
    version = contract["constants"]["CODEX_CLIENT_VERSION"]
    stale: list[str] = []
    for path in (PY_CONFIG, RUST_CHATGPT):
        source = path.read_text(encoding="utf-8")
        updated, count = CONSTANT.subn(lambda match: f'{match.group("prefix")}"{version}"', source)
        if count != 1:
            print(
                f"contract-sync: expected one CODEX_CLIENT_VERSION in "
                f"{path.relative_to(ROOT)}, found {count}",
                file=sys.stderr,
            )
            return 1
        if updated != source:
            if not args.check:
                path.write_text(updated, encoding="utf-8")
            stale.append(path.relative_to(ROOT).as_posix())

    if args.check and stale:
        print(
            "contract-sync: stale Codex client version in " + ", ".join(stale),
            file=sys.stderr,
        )
        return 1
    print(f"contract-sync: ok (Codex client version {version})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
