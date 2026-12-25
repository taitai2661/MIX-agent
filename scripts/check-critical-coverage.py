#!/usr/bin/env python3
"""Fail when a critical backend module drops below its coverage floor.

The global 60% floor says nothing about auth, secrets, backup or policy code:
a large well-tested router can hide an untested credential path. Floors live
in ``thresholds.yaml`` under ``coverage.critical_modules`` keyed by a module
path suffix, so the Docker test image (where sources are under ``/app``) and a
local checkout (``apps/server``) are matched the same way.

Run after ``pytest --cov=mix_agent`` in the same shell so ``COVERAGE_FILE``
points at the measured data.

Usage::
    python scripts/check-critical-coverage.py
"""

from __future__ import annotations

import os
import sys

from _contract import ROOT

try:
    import yaml  # type: ignore
except ImportError:
    print("PyYAML is required: python -m pip install PyYAML==6.0.2", file=sys.stderr)
    sys.exit(2)

try:
    from coverage import Coverage
except ImportError:
    print("coverage is required: install pytest-cov or coverage", file=sys.stderr)
    sys.exit(2)


def coverage_percent(cov: Coverage, suffix: str) -> tuple[float, int, int] | None:
    """Return (percent, statements, missing) for the measured module suffix."""
    data = cov.get_data()
    candidates = [path for path in data.measured_files() if path.replace("\\", "/").endswith(suffix)]
    if not candidates:
        return None
    # One module must appear once; if several checkouts are measured, take the
    # best-covered one so a stale path cannot mask the real run.
    best: tuple[float, int, int] | None = None
    for path in candidates:
        _filename, statements, _excluded, missing, _missing_text = cov.analysis2(path)
        total = len(statements)
        if total == 0:
            continue
        covered = total - len(missing)
        percent = 100.0 * covered / total
        if best is None or percent > best[0]:
            best = (percent, total, len(missing))
    return best


def main() -> int:
    config = yaml.safe_load((ROOT / "thresholds.yaml").read_text())
    floors = (config.get("coverage") or {}).get("critical_modules") or {}
    if not floors:
        print("critical coverage: no coverage.critical_modules entries configured")
        return 0

    data_file = os.environ.get("COVERAGE_FILE", ".coverage")
    cov = Coverage(data_file=data_file)
    cov.load()
    failures: list[str] = []
    for suffix, floor in floors.items():
        result = coverage_percent(cov, suffix)
        if result is None:
            failures.append(f"{suffix}: no coverage data measured (expected >= {floor}%)")
            continue
        percent, total, missing = result
        status = "ok" if percent >= floor else "FAIL"
        print(
            f"critical coverage [{status}] {suffix}: {percent:.1f}% (floor {floor}%, missing {missing}/{total})"
        )
        if percent < floor:
            failures.append(f"{suffix}: {percent:.1f}% is below the {floor}% floor")

    if failures:
        for failure in failures:
            print(f"::error::{failure}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
