"""Backup/restore + compose healthcheck regression gates (Docker-free).

Covers the P0/P1 gaps:
- encrypted backup seal/unseal roundtrip and rejection of bad input,
- validate() refuses active runs and never accepts secrets/auth state/sessions,
- restore() refuses to start while a Run is active,
- artifact checksums are verified before a restore can swap any data,
- every runner has a healthcheck (silent-death detection),
- db-backup keeps 10 generations before migrate,
- thresholds.yaml stays in sync with the pyright budget script.
"""

import asyncio
import base64
import hashlib
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PASSWORD = "correct-horse-battery-staple-123"


def _tables():
    from mix_agent.db.models import Base

    return {table.name: [] for table in Base.metadata.sorted_tables}


def _archive(tables=None, **overrides):
    """Seal a minimal but structurally valid version-2 archive."""
    from mix_agent.storage.backup import seal

    payload = {
        "version": 2,
        "schema": "0010",
        "tables": tables if tables is not None else _tables(),
        "artifacts": {},
        "workspace": {},
        "mcp_shared": {},
        "mcp_volumes": {"volumes": {}},
        "secrets_included": False,
    }
    payload.setdefault("tables", _tables())["users"] = [
        {"id": "admin-1", "username": "admin", "password_hash": "hash", "singleton": 1}
    ]
    payload.update(overrides)
    return seal(json.dumps(payload).encode(), PASSWORD)


def test_seal_unseal_roundtrip():
    from mix_agent.storage.backup import MAX_SIZE, seal, unseal

    payload = b'{"db": "fake", "keys": "fake"}'
    raw = seal(payload, PASSWORD)
    assert raw.startswith(b"MIXBACKUP1\n")
    assert len(raw) < MAX_SIZE
    assert unseal(raw, PASSWORD) == payload


def test_unseal_rejects_wrong_password_and_bad_magic():
    from cryptography.exceptions import InvalidTag
    from mix_agent.storage.backup import seal, unseal

    raw = seal(b"hello", PASSWORD)
    with pytest.raises((InvalidTag, ValueError)):
        unseal(raw, "wrong-password-0000000000000000")
    with pytest.raises(ValueError):
        unseal(b"NOTABACKUP", PASSWORD)


def test_unseal_size_guard_uses_max_size(monkeypatch):
    """Keep the guard test cheap: no 256MB allocation just to cross the cap."""
    from mix_agent.storage import backup

    monkeypatch.setattr(backup, "MAX_SIZE", 128)
    with pytest.raises(ValueError, match="Invalid backup file"):
        backup.unseal(backup.MAGIC + b"x" * 128, PASSWORD)


def test_validate_drops_secrets_auth_states_and_sessions():
    """Archives may *contain* those tables, but none of their rows may survive."""
    from mix_agent.storage.backup import validate

    tables = _tables()
    tables["secrets"] = [{"id": "secret-1", "data": {"api_key": "must-not-restore"}}]
    tables["mcp_auth_states"] = [{"id": "auth-1", "data": {"access_token": "must-not-restore"}}]
    tables["sessions"] = [{"id": "session-1", "data": {"csrf": "must-not-restore"}}]
    tables["mcp_connections"] = [
        {
            "id": "conn-1",
            "data": {"secret_id": "secret-1", "enabled": True, "state": "connected"},
        }
    ]
    payload = validate(_archive(tables), PASSWORD)
    for name in ("secrets", "mcp_auth_states", "sessions"):
        assert payload["tables"][name] == []
    connection = payload["tables"]["mcp_connections"][0]["data"]
    assert "secret_id" not in connection
    assert connection["secret_required"] is True
    assert connection["state"] == "needs_configuration"
    assert connection["enabled"] is False


def test_validate_rejects_archive_with_active_run():
    from mix_agent.storage.backup import validate

    tables = _tables()
    tables["runs"] = [{"id": "run-1", "status": "running"}]
    with pytest.raises(ValueError, match="active runs"):
        validate(_archive(tables), PASSWORD)


def test_restore_refuses_while_a_run_is_active(monkeypatch):
    """check_idle() must gate restore before any payload validation or write."""
    from mix_agent.storage import backup

    class BusyDb:
        def scalar(self, query):
            return "run-1"  # an id for the active-Run query

    def forbidden(*args, **kwargs):
        raise AssertionError("validate() must not run while a Run is active")

    monkeypatch.setattr(backup, "validate", forbidden)
    with pytest.raises(ValueError, match="すべての実行を停止してからバックアップしてください"):
        asyncio.run(backup.restore(BusyDb(), b"not-a-real-archive", PASSWORD))


def test_validate_rejects_artifact_checksum_mismatch():
    from mix_agent.storage.backup import validate

    file_id = "11111111-1111-1111-1111-111111111111"
    content = b"the real artifact bytes"
    tables = _tables()
    tables["artifacts"] = [{"id": file_id, "data": {"sha256": hashlib.sha256(b"other").hexdigest()}}]
    artifacts = {file_id: base64.b64encode(content).decode()}
    with pytest.raises(ValueError, match="Artifact checksum mismatch"):
        validate(_archive(tables, artifacts=artifacts), PASSWORD)

    tables["artifacts"][0]["data"]["sha256"] = hashlib.sha256(content).hexdigest()
    assert validate(_archive(tables, artifacts=artifacts), PASSWORD)["tables"]["artifacts"]


def test_compose_runners_have_healthchecks_and_backup_keeps_10():
    """All runners must expose a healthcheck; db-backup must retain 10 dumps."""
    yaml = pytest.importorskip("yaml")
    doc = yaml.safe_load((ROOT / "compose.yaml").read_text())
    services = doc["services"]
    for name in (
        "execution-runner",
        "browser-runner",
        "browser-provisioner",
        "mcp-runner",
        "mcp-manager",
        "egress-proxy",
        "app",
        "db",
    ):
        assert "healthcheck" in services[name], f"{name} is missing a healthcheck"
    # db-backup keeps the ten newest dumps (see compose.yaml command).
    backup_cmd = " ".join(services["db-backup"].get("command", []))
    assert "tail -n +11" in backup_cmd


def test_thresholds_match_pyright_budget():
    yaml = pytest.importorskip("yaml")
    thresholds = yaml.safe_load((ROOT / "thresholds.yaml").read_text())
    budget_text = (ROOT / "scripts" / "check-pyright-budget.py").read_text()
    assert f"BASELINE_WARNINGS = {thresholds['pyright']['max_warnings']}" in budget_text
