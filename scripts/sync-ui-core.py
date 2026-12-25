#!/usr/bin/env python3
"""Copy the shared pure UI helpers into both UI editions.

``redactForLog`` was duplicated byte-for-byte between ``apps/web`` and
``apps/desktop/ui``. The two editions intentionally keep separate pnpm
workspaces and lockfiles, so the canonical source lives in
``packages/ui-core`` and this script writes the copies under each edition's
``src/lib``.

Usage::

    python3 scripts/sync-ui-core.py
    python3 scripts/sync-ui-core.py --check
"""

from __future__ import annotations

import argparse
import sys

from _contract import ROOT

CANONICAL = ROOT / "packages/ui-core"
WEB = ROOT / "apps/web/src/lib"
DESKTOP = ROOT / "apps/desktop/ui/src/lib"

COPIES = (
    ("redact.ts", WEB / "redact.ts"),
    ("redact.ts", DESKTOP / "redact.ts"),
    ("redact.test.ts", WEB / "redact.test.ts"),
    ("redact.test.ts", DESKTOP / "redact.test.ts"),
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    stale: list[str] = []
    for name, destination in COPIES:
        content = (CANONICAL / name).read_text(encoding="utf-8")
        current = destination.read_text(encoding="utf-8") if destination.exists() else None
        if current == content:
            continue
        if args.check:
            stale.append(destination.relative_to(ROOT).as_posix())
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(content, encoding="utf-8")

    if stale:
        print(
            "ui-core-sync: stale generated file(s): " + ", ".join(stale),
            file=sys.stderr,
        )
        return 1
    if not args.check:
        print("ui-core-sync: updated " + str(len(COPIES)) + " generated file(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
