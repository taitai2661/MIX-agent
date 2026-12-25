"""Guards for the repository's own configuration files.

These are cheap invariants that do not need a database: the Python tooling
configuration is duplicated between the root and `apps/server` for good
reasons, so the duplication is asserted instead of left to drift.
"""

import configparser
import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

_SERVER_ROOT = ROOT / "apps" / "server"


def _paths(base: Path, values) -> set[Path]:
    """Resolve testpaths to absolute paths relative to their own config."""
    return {(base / value.strip()).resolve() for value in values if value.strip()}


def ruff_check_paths(ci: str) -> list[str]:
    """Directories passed to ``ruff check`` in the CI workflow.

    Strip YAML comments and shell continuations first, so a comment mentioning
    `ruff check`, a reformatted command or a `ruff format --check` invocation
    cannot be mistaken for the lint step.
    """
    commands = "\n".join(re.sub(r"(?<!\S)#.*$", "", line) for line in ci.splitlines())
    commands = re.sub(r"\\\s*\n\s*", " ", commands)
    for line in commands.splitlines():
        tokens = line.split()
        if "ruff" not in tokens:
            continue
        tail = tokens[tokens.index("ruff") + 1 :]
        if "check" not in tail:
            continue
        return [
            token
            for token in tail[tail.index("check") + 1 :]
            if re.fullmatch(r"[A-Za-z0-9_./-]+", token.strip("'\""))
        ]
    raise AssertionError("CI workflow has no `ruff check` command")


def test_pytest_configs_agree_on_mode_and_testpaths():
    root = configparser.ConfigParser()
    root.read(ROOT / "pytest.ini", encoding="utf-8")
    server = tomllib.loads((ROOT / "apps/server/pyproject.toml").read_text(encoding="utf-8"))

    pytest_options = server["tool"]["pytest"]["ini_options"]
    # `pythonpath` is intentionally config-local (the container mounts the
    # checkout at /workspace), but both must agree about how tests run and
    # where they live.
    assert pytest_options["asyncio_mode"] == root["pytest"]["asyncio_mode"]
    # Gate scripts are loaded by importlib from tests/unit/test_gate_scripts.py;
    # both the checkout root and scripts/ must be importable from either config.
    assert {"../..", "../../scripts"} <= set(pytest_options["pythonpath"])
    # Both configs name the same directories, relative to their own root: the
    # root config says `tests apps/server/tests`, the server config says
    # `../../tests` and `tests`. Compare resolved full paths, not basenames —
    # `../wrong/tests` used to look identical to the real directory.
    root_paths = _paths(ROOT, re.split(r"[,\s]+", root["pytest"]["testpaths"]))
    server_paths = _paths(_SERVER_ROOT, pytest_options["testpaths"])
    assert root_paths == server_paths
    assert ROOT / "tests" in root_paths


def test_ruff_has_a_single_configuration():
    # One config means `ruff check` behaves the same from the repo root, from
    # apps/server, and in CI. A nested `[tool.ruff]` would silently win for that
    # subtree and re-narrow the scope, which is how `runners/` went unlinted.
    assert (ROOT / "ruff.toml").exists()
    server = tomllib.loads((ROOT / "apps/server/pyproject.toml").read_text(encoding="utf-8"))
    assert "ruff" not in server.get("tool", {})


def test_ruff_covers_every_python_surface():
    # The root config alone does not prove coverage; the CI invocation decides
    # which directories are linted, so assert against that list.
    ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    linted = ruff_check_paths(ci)
    for surface in (
        "apps/server",
        "runners",
        "deploy",
        "scripts",
        "tests",
        "experiments",
        "packages",
    ):
        assert surface in linted, f"{surface} is not linted in CI"


def test_windows_bundle_tool_prefetch_matches_pinned_tauri_cli():
    # The prefetch action hardcodes tauri-bundler's NSIS/WiX tool versions and
    # cache directory names. A CLI bump that forgets the action leaves it
    # populating stale directories, so the bundler re-downloads at the end of
    # the Windows build and hits the flaky asset endpoints again.
    desktop = json.loads((ROOT / "apps/desktop/package.json").read_text(encoding="utf-8"))
    cli_version = desktop["devDependencies"]["@tauri-apps/cli"]
    # Exact pin only: a caret range can resolve a new bundler without a diff.
    assert re.fullmatch(r"\d+\.\d+\.\d+", cli_version), (
        "@tauri-apps/cli must be pinned exactly so the prefetch action stays in lockstep; "
        f"got {cli_version!r}"
    )
    action = (ROOT / ".github/actions/prefetch-tauri-windows-tools/action.yml").read_text(encoding="utf-8")
    expected = {
        "2.13.0": ("NSIS-3.13", "WixTools-3.14.1", "nsis_tauri_utils-0.6.1"),
    }
    assert cli_version in expected, (
        "Add the tauri-bundler tool markers for the new @tauri-apps/cli pin and sync "
        ".github/actions/prefetch-tauri-windows-tools/action.yml"
    )
    for marker in expected[cli_version]:
        assert marker in action, f"prefetch action is missing {marker} for @tauri-apps/cli {cli_version}"


def test_compose_test_database_has_no_committed_password():
    compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    # The throwaway test DB uses trust auth on an internal network; a password
    # file in the repository would be a real (if low-value) credential.
    assert "test-db-password" not in compose
    assert not (ROOT / "deploy/docker/test-db-password").exists()


def test_repo_configs_are_copied_into_test_image():
    # These tests run from /workspace inside the Docker test image. A missing
    # COPY shows up as FileNotFoundError in CI, not as a config drift failure.
    dockerfile = (ROOT / "deploy" / "docker" / "Dockerfile").read_text(encoding="utf-8")
    test_stage = dockerfile.split("FROM runtime AS test", 1)[1].split("\nFROM ", 1)[0]
    copy_lines = [line for line in test_stage.splitlines() if line.startswith("COPY ")]
    for name in (
        "pytest.ini",
        "ruff.toml",
        "compose.yaml",
        "thresholds.yaml",
        "apps/server/pyproject.toml",
        ".github/workflows/ci.yml",
        "scripts/",
    ):
        assert any(name in line and "/workspace" in line for line in copy_lines), (
            f"{name} is not copied into /workspace in the test image"
        )
