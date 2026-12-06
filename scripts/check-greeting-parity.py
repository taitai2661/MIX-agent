#!/usr/bin/env python3
"""Cross-edition consistency check for the chat greeting.

``desktop/`` and ``docker/`` deliberately share no code (see the root README),
so the greeting pools, their id-keyed English maps and the suggestion text are
duplicated by hand. That duplication drifts silently: a fix applied to one
edition (a typo, a new fragment, a translation) is easily forgotten in the
other, and a fragment without an English entry silently falls back to Japanese.

This script fails (exit status 1) when:

  * a fragment id present in both editions has a different Japanese text,
    except for the vocabulary differences listed in ``ALLOWED_DIVERGENCE``
  * a fragment has no English entry in its edition's ``translations.ts``
  * a greeting suggestion label/prompt has no English entry
  * a fragment id or Japanese text is duplicated inside one edition
  * a fragment id exists in only one edition (unless explicitly allowed below)
  * a shared fragment id has a different English text
  * an edition's generated `translations.ts` drifted from the canonical map in
    `packages/greeting-core/translations.ts` (missing, extra or changed key)

Usage::

    python3 scripts/check-greeting-parity.py

It is also wired into ``.github/workflows/ci.yml``.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from _contract import ROOT

CANONICAL_TRANSLATIONS = ROOT / "packages/greeting-core/translations.ts"

EDITIONS = {
    "desktop": {
        "pools": ROOT / "apps/desktop/ui/src/features/chat/greeting/pools.ts",
        "compose": ROOT / "apps/desktop/ui/src/features/chat/greeting/compose.ts",
        "suggestions": ROOT / "apps/desktop/ui/src/features/chat/greeting/suggestions.ts",
        "translations": ROOT / "apps/desktop/ui/src/features/chat/greeting/translations.ts",
    },
    "docker": {
        "pools": ROOT / "apps/web/src/features/chat/greeting/pools.ts",
        "compose": ROOT / "apps/web/src/features/chat/greeting/compose.ts",
        "suggestions": ROOT / "apps/web/src/features/chat/greeting/suggestions.ts",
        "translations": ROOT / "apps/web/src/features/chat/greeting/translations.ts",
    },
}

# Shared fragment ids that intentionally differ in wording between the editions:
# the Desktop edition says "スレッド" where the Docker edition says "会話"
# (see desktop/README.md). The Japanese text still differs; the English text is
# now the single canonical wording from packages/greeting-core/translations.ts.
ALLOWED_DIVERGENCE = {"ac-1", "wk-3"}

# Fragment ids that deliberately exist on only one side. All of them are
# Desktop-only because its greeting composes two extra branches that Docker's
# greeting pool does not have:
#   * a "project scope" branch keyed off the active project folder
#     (`compose.test.ts` asserts `pc-1` with a project and `np-1` without one):
#       np-1..3, pc-1..3, and the matching note fragments nt-20..21;
#   * an Agent-mode note about reviewable diffs (`nt-17..19`, selected only for
#     agent mode in `index.test.ts`), which the Docker note pool has no equivalent for.
# Every other one-sided id is drift.
ALLOWED_ONE_SIDED = {
    "desktop": {
        "np-1",
        "np-2",
        "np-3",
        "pc-1",
        "pc-2",
        "pc-3",
        "nt-17",
        "nt-18",
        "nt-19",
        "nt-20",
        "nt-21",
    },
    "docker": set(),
}

SENTENCE = re.compile(r'sentence\(\s*"([^"]*)"\s*,\s*"((?:[^"\\]|\\.)*)"')
LABEL = re.compile(r'label:\s*"((?:[^"\\]|\\.)*)"')
PROMPT = re.compile(r'prompt:\s*"((?:[^"\\]|\\.)*)"')
SUGGESTION_ID = re.compile(r'id:\s*"(sg-[^"]*)"')
TRANSLATION = re.compile(r'"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"')


def unescape(raw: str) -> str:
    return raw.replace('\\"', '"').replace("\\\\", "\\")


def parse_fragments(
    paths: dict[str, Path], name: str, problems: list[str]
) -> tuple[dict[str, str], list[str]]:
    """id -> Japanese text, from the pools and the compose fallback.

    The compose fallback text legitimately repeats a pools fragment, so the
    duplicate *text* check runs against the pools-only texts returned alongside.
    Ids, in contrast, must be unique across both files of one edition.
    """
    fragments: dict[str, str] = {}
    pool_texts: list[str] = []
    for key in ("pools", "compose"):
        text = paths[key].read_text(encoding="utf-8")
        for match in SENTENCE.finditer(text):
            fragment_id = match.group(1)
            if fragment_id in fragments:
                problems.append(f"{name}: duplicated fragment id: {fragment_id}")
            fragments[fragment_id] = unescape(match.group(2))
            if key == "pools":
                pool_texts.append(unescape(match.group(2)))
    return fragments, pool_texts


def parse_suggestions(path: Path) -> dict[str, str]:
    """`<id>.label` / `<id>.prompt` -> Japanese text."""
    source = path.read_text(encoding="utf-8")
    suggestions: dict[str, str] = {}
    for block in re.split(r'(?=id:\s*"sg-)', source):
        match = SUGGESTION_ID.search(block)
        if not match:
            continue
        label = LABEL.search(block)
        prompt = PROMPT.search(block)
        if label:
            suggestions[f"{match.group(1)}.label"] = unescape(label.group(1))
        if prompt:
            suggestions[f"{match.group(1)}.prompt"] = unescape(prompt.group(1))
    return suggestions


def parse_translations(path: Path) -> dict[str, str]:
    return {
        unescape(key): unescape(value) for key, value in TRANSLATION.findall(path.read_text(encoding="utf-8"))
    }


def main() -> int:
    problems: list[str] = []
    editions: dict[str, dict[str, dict[str, str]]] = {}
    canonical = parse_translations(CANONICAL_TRANSLATIONS)

    for name, paths in EDITIONS.items():
        fragments, pool_texts = parse_fragments(paths, name, problems)
        suggestions = parse_suggestions(paths["suggestions"])
        translations = parse_translations(paths["translations"])

        # translations.ts is generated from packages/greeting-core; a hand edit
        # in one edition silently desynchronises the English UI.
        for key in sorted(set(translations) - set(canonical)):
            problems.append(f"{name}: translation {key!r} is not in the canonical map")
        for key in sorted(set(canonical) - set(translations)):
            problems.append(f"{name}: missing canonical translation {key!r}")
        for key in sorted(set(canonical) & set(translations)):
            if canonical[key] != translations[key]:
                problems.append(
                    f"{name}: translation {key!r} drifted from canonical: "
                    f"{translations[key]!r} != {canonical[key]!r}"
                )

        for key, text in {**fragments, **suggestions}.items():
            if key not in translations:
                problems.append(f"{name}: no English entry for {key}: {text!r}")

        for text in sorted({t for t in pool_texts if pool_texts.count(t) > 1}):
            problems.append(f"{name}: duplicated fragment text: {text!r}")

        editions[name] = {"fragments": fragments, "translations": translations}

    desktop = editions["desktop"]
    docker = editions["docker"]

    desktop_ids = set(desktop["fragments"])
    docker_ids = set(docker["fragments"])
    for edition, ids, other in (("desktop", desktop_ids, docker_ids), ("docker", docker_ids, desktop_ids)):
        allowed = ALLOWED_ONE_SIDED[edition]
        for fragment_id in sorted(ids - other - allowed):
            problems.append(f"{edition}-only fragment id: {fragment_id}")
        for fragment_id in sorted(allowed & other):
            problems.append(
                f"{edition}: documented one-sided id {fragment_id} is now shared; "
                "remove it from ALLOWED_ONE_SIDED"
            )

    for fragment_id in sorted(desktop_ids & docker_ids):
        if fragment_id in ALLOWED_DIVERGENCE:
            continue
        if desktop["fragments"][fragment_id] != docker["fragments"][fragment_id]:
            problems.append(
                f"shared fragment {fragment_id} differs (ja): "
                f"desktop={desktop['fragments'][fragment_id]!r} "
                f"docker={docker['fragments'][fragment_id]!r}"
            )
        if desktop["translations"].get(fragment_id) != docker["translations"].get(fragment_id):
            problems.append(
                f"shared fragment {fragment_id} differs (en): "
                f"desktop={desktop['translations'].get(fragment_id)!r} "
                f"docker={docker['translations'].get(fragment_id)!r}"
            )

    print(
        f"desktop fragments: {len(desktop['fragments'])}  "
        f"docker fragments: {len(docker['fragments'])}  "
        f"shared: {len(desktop_ids & docker_ids)}  "
        f"desktop-only: {len(desktop_ids - docker_ids)}  "
        f"docker-only: {len(docker_ids - desktop_ids)}"
    )

    if problems:
        print("\nGreeting parity check failed:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1

    print("Greeting parity check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
