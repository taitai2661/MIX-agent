#!/usr/bin/env python3
"""thresholds.yaml と CI/スクリプトの分散値が一致するか検証する。

数値ゲートの二重管理 (ci.yml コメント / check-pyright-budget.py BASELINE_WARNINGS /
retrieval-bench 閾値) のドリフトを検出する。`make thresholds` から実行。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from _contract import ROOT

try:
    import yaml  # type: ignore
except ImportError:
    print("PyYAML is required: python -m pip install PyYAML==6.0.2", file=sys.stderr)
    sys.exit(2)

failures: list[str] = []


def check(pattern: str, path: Path, label: str) -> None:
    text = path.read_text()
    if not re.search(pattern, text):
        failures.append(f"{label}: pattern {pattern!r} not found in {path.relative_to(ROOT)}")


def vite_global_thresholds(path: Path) -> dict[str, str]:
    """Read the global coverage floors, stopping before per-file overrides."""
    lines = path.read_text().splitlines()
    start = next((i for i, line in enumerate(lines) if re.search(r"\bthresholds\s*:\s*\{", line)), None)
    if start is None:
        failures.append(f"{path.relative_to(ROOT)}: no coverage thresholds block")
        return {}
    indent = len(lines[start]) - len(lines[start].lstrip())
    values: dict[str, str] = {}
    for line in lines[start + 1 :]:
        stripped = line.strip()
        current_indent = len(line) - len(line.lstrip())
        if not stripped or stripped.startswith("//"):
            continue
        if current_indent <= indent and stripped.startswith("}"):
            break
        # Per-file overrides follow the global floors and are intentionally
        # lower for legacy panels; they are not the global budget.
        if stripped.startswith(('"', "'")):
            break
        match = re.match(r"(lines|functions|branches)\s*:\s*([0-9.]+)", stripped)
        if match:
            values[match.group(1)] = match.group(2)
    return values


def same_number(left, right) -> bool:
    """Compare 60 / 60.0 / '60' as the same numeric floor."""
    try:
        return float(left) == float(right)
    except (TypeError, ValueError):
        return False


def main() -> int:
    doc = yaml.safe_load((ROOT / "thresholds.yaml").read_text())
    ci = ROOT / ".github" / "workflows" / "ci.yml"
    budget = ROOT / "scripts" / "check-pyright-budget.py"
    makefile = ROOT / "Makefile"
    desktop_bundle = ROOT / "scripts" / "check-desktop-bundle.mjs"
    desktop_budget = ROOT / "apps" / "desktop" / "scripts" / "check-bundle-budget.mjs"
    web_vite = ROOT / "apps" / "web" / "vite.config.ts"
    desktop_vite = ROOT / "apps" / "desktop" / "ui" / "vite.config.ts"

    cov = doc["coverage"]["python_min"]
    check(rf"--cov-fail-under[=-]{cov}", ci, "python coverage gate")
    rcore = doc["coverage"]["rust_core_min"]
    check(rf"--fail-under-lines {rcore}", ci, "rust coverage gate")
    rec = doc["retrieval"]
    check(rf"--min-recall5 {rec['min_recall5']}", ci, "recall5 gate")
    check(rf"--min-mrr {rec['min_mrr']}", ci, "mrr gate")

    maxw = doc["pyright"]["max_warnings"]
    check(rf"BASELINE_WARNINGS = {maxw}", budget, "pyright baseline")
    check(rf"--max-warnings {maxw}", makefile, "make check-py budget")
    check(rf"--max-warnings {maxw}", ci, "ci pyright budget")

    bundle = doc.get("bundle", {})
    if bundle:
        check(rf"{bundle['desktop_initial_kb']} \* 1024", desktop_bundle, "desktop initial chunk budget")
        check(
            rf"TOTAL_BUDGET = {bundle['desktop_total_kb']} \* 1024",
            desktop_bundle,
            "desktop total asset budget",
        )
        check(
            rf"PER_CHUNK_RAW_BUDGET = {bundle['desktop_per_chunk_kb']}_000",
            desktop_budget,
            "desktop per-chunk budget",
        )
        check(
            rf"TOTAL_GZIP_BUDGET = {bundle['desktop_total_gzip_kb']}_000",
            desktop_budget,
            "desktop total gzip budget",
        )
        check(
            rf"chunkSizeWarningLimit: {bundle['desktop_per_chunk_kb']}",
            desktop_vite,
            "vite chunk warning limit",
        )

    # The yaml is the single source of truth for numeric gates: a changed
    # vitest coverage floor must be mirrored here or this gate fails.
    for config, prefix in ((web_vite, "web"), (desktop_vite, "desktop_ui")):
        values = vite_global_thresholds(config)
        for metric in ("lines", "functions", "branches"):
            key = f"{prefix}_{metric}_min"
            expected = doc["coverage"].get(key)
            actual = values.get(metric)
            if expected is None:
                failures.append(f"coverage.{key}: missing from thresholds.yaml")
            elif actual is None:
                failures.append(f"coverage.{key}: no global {metric} floor in {config.relative_to(ROOT)}")
            elif not same_number(expected, actual):
                failures.append(
                    f"coverage.{key}: thresholds.yaml={expected} but {config.relative_to(ROOT)} has {actual}"
                )

    if failures:
        print("threshold drift detected:")
        for f in failures:
            print(f"  - {f}")
        return 1
    print(f"thresholds OK (pyright budget {maxw}, coverage {cov}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
