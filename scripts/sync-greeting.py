#!/usr/bin/env python3
"""Copy the shared greeting modules into both UI editions.

The greeting calendar, translator and id-keyed English map were 95–100%
identical in ``apps/web`` and ``apps/desktop/ui``. The editions keep separate
pnpm workspaces and Docker builds, so they cannot import a shared npm package
at build time; the canonical source lives in ``packages/greeting-core`` and
this script writes the two copies. The translator's i18n import path is the
one genuinely edition-specific detail and is rewritten for the desktop copy.

The rest of the greeting (pools, signals, suggestions, compose) still has real
edition-specific branches and is guarded by ``check-greeting-parity.py``.

Usage::

    python3 scripts/sync-greeting.py
    python3 scripts/sync-greeting.py --check
"""

from __future__ import annotations

import argparse
import sys

from _contract import ROOT, fail

CANONICAL = ROOT / "packages/greeting-core"
WEB = ROOT / "apps/web/src/features/chat/greeting"
DESKTOP = ROOT / "apps/desktop/ui/src/features/chat/greeting"

# (canonical file, destination, import rewrites)
COPIES = (
    ("calendar.ts", WEB / "calendar.ts", {}),
    ("calendar.ts", DESKTOP / "calendar.ts", {}),
    ("calendar.test.ts", WEB / "calendar.test.ts", {}),
    ("calendar.test.ts", DESKTOP / "calendar.test.ts", {}),
    ("translate.ts", WEB / "translate.ts", {}),
    ("translate.ts", DESKTOP / "translate.ts", {"@/app/i18n": "@/lib/i18n"}),
    # The English map has no edition-specific import path; both copies must be
    # byte-identical to the canonical union of ids.
    ("translations.ts", WEB / "translations.ts", {}),
    ("translations.ts", DESKTOP / "translations.ts", {}),
)


def render(name: str, rewrites: dict[str, str]) -> str:
    text = (CANONICAL / name).read_text(encoding="utf-8")
    for old, new in rewrites.items():
        if old not in text:
            fail(f"greeting-sync: {name} no longer imports {old}")
        text = text.replace(old, new)
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    stale: list[str] = []
    for name, destination, rewrites in COPIES:
        content = render(name, rewrites)
        current = destination.read_text(encoding="utf-8") if destination.exists() else None
        if current == content:
            continue
        if args.check:
            stale.append(destination.relative_to(ROOT).as_posix())
        else:
            destination.write_text(content, encoding="utf-8")

    if stale:
        print(
            "greeting-sync: stale generated file(s): " + ", ".join(stale),
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
