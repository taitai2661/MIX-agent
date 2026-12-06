"""Shared helpers for the repository contract checks.

Each ``check-*.py`` script was carrying its own copy of ``ROOT``, a
``fail()`` that prefixes the script name, and a ``read()`` that reports the
path relative to the repository. Keeping one implementation here means a
missing file is reported the same way by every gate and a new check does not
start by copying twenty lines of plumbing.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def fail(message: str) -> None:
    """Print an already-prefixed message and exit."""

    print(message, file=sys.stderr)
    raise SystemExit(1)


def checker(program: str) -> tuple[Callable[[str], None], Callable[[Path], str]]:
    """Return ``(fail, read)`` bound to the given gate's name."""

    def fail(message: str) -> None:
        print(f"{program}: {message}", file=sys.stderr)
        raise SystemExit(1)

    def read(path: Path) -> str:
        try:
            return path.read_text(encoding="utf-8")
        except OSError as exc:
            fail(f"cannot read {path.relative_to(ROOT)}: {exc}")

    return fail, read


def read_text(path: Path) -> str:
    """Read a UTF-8 file, reporting a stable repository-relative error."""

    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise SystemExit(f"contract: cannot read {path.relative_to(ROOT)}: {exc}") from exc
