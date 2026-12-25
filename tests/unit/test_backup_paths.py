"""Docker-free coverage for backup create/validate/restore edge paths."""

from __future__ import annotations

import asyncio
import base64
import json
from contextlib import contextmanager

import pytest
from mix_agent.auth import security
from mix_agent.db.models import Base
from mix_agent.storage import backup

PASSWORD = "test-only-password"


def _tables():
    return {table.name: [] for table in Base.metadata.sorted_tables}


def _archive(tables=None, **overrides):
    payload = {
        "version": 2,
        "schema": "0010",
        "tables": tables if tables is not None else _tables(),
        "artifacts": {},
        "workspace": {"files": {}},
        "mcp_shared": {"volumes": {}},
        "mcp_volumes": {"volumes": {}},
        "secrets_included": False,
    }
    if not payload["tables"].get("users"):
        payload["tables"]["users"] = [
            {"id": "admin-1", "username": "admin", "password_hash": "hash", "singleton": 1}
        ]
    payload.update(overrides)
    return backup.seal(json.dumps(payload).encode(), PASSWORD)


class Mappings:
    def __init__(self, rows):
        self._rows = rows

    def mappings(self):
        return self._rows


class FakeDb:
    """Minimal session double for backup create/restore."""

    def __init__(self, scalar=None, connections=None, execute_rows=None):
        self._scalar = scalar or (lambda _q: None)
        self._connections = connections or []
        self._execute_rows = execute_rows or {}
        self.scalars_calls = 0
        self.executed = []
        self.rolled_back = 0

    def scalar(self, query):
        return self._scalar(query)

    def scalars(self, _query):
        self.scalars_calls += 1
        return list(self._connections)

    def execute(self, statement, *_args, **_kwargs):
        text = str(statement)
        for table_name, rows in self._execute_rows.items():
            if f"FROM {table_name}" in text:
                return Mappings(rows)
        return Mappings([])

    def rollback(self):
        self.rolled_back += 1


class FakeEngine:
    def __init__(self):
        self.executed = []

    @contextmanager
    def begin(self):
        conn = self

        class Connection:
            def execute(self, statement, rows=None):
                self_outer = conn
                self_outer.executed.append((str(statement), rows))

        yield Connection()


class Connection:
    def __init__(self, runtime="oci", **extra):
        self.id = "conn-1"
        self.data = {"runtime": {"driver": runtime}, **extra}


@pytest.fixture
def data_dirs(tmp_path, monkeypatch):
    data = tmp_path / "data"
    keys = tmp_path / "keys"
    artifacts = data / "artifacts"
    artifacts.mkdir(parents=True)
    keys.mkdir(parents=True)
    (keys / "master.key").write_bytes(b"k" * 32)
    monkeypatch.setattr(backup.config, "DATA", data)
    monkeypatch.setattr(backup.config, "KEYS", keys)
    monkeypatch.setattr(backup.config, "ARTIFACTS", artifacts)
    monkeypatch.setattr(security.config, "KEYS", keys)
    monkeypatch.setattr(security, "KEY_RING", {})
    monkeypatch.setattr(backup.egress_policy, "write_policy_best_effort", lambda *_a, **_k: None)
    yield data, keys, artifacts
    monkeypatch.setattr(security, "KEY_RING", {})


def test_check_idle_rejects_active_runs_and_scheduled_runs():
    with pytest.raises(ValueError, match="すべての実行を停止"):
        backup.check_idle(FakeDb(scalar=lambda q: "run-1" if "runs" in str(q) else None))

    calls = {"n": 0}

    def scheduled_only(query):
        text = str(query)
        if "scheduled" in text:
            return "sched-1"
        return None

    with pytest.raises(ValueError, match="定期実行"):
        backup.check_idle(FakeDb(scalar=scheduled_only))
    assert calls["n"] == 0


def test_create_snapshots_artifacts_and_strips_secret_references(data_dirs, monkeypatch):
    data, _keys, artifacts = data_dirs
    (artifacts / "file.txt").write_text("artifact body")
    (artifacts / "link.txt").symlink_to(artifacts / "file.txt")
    calls = []

    async def fake_runner(service, path, payload=None):
        calls.append((service, path, payload))
        return {"service": service, "path": path}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    connection = Connection("oci", secret_id="secret-1", enabled=True, state="connected")
    row = {
        "id": "conn-1",
        "data": {
            "runtime": {"driver": "oci"},
            "secret_id": "secret-1",
            "enabled": True,
            "state": "connected",
        },
    }
    db = FakeDb(connections=[connection], execute_rows={"mcp_connections": [row]})
    raw = asyncio.run(backup.create(db, PASSWORD))
    payload = json.loads(backup.unseal(raw, PASSWORD))
    assert payload["version"] == 2
    assert payload["artifacts"] == {"file.txt": base64.b64encode(b"artifact body").decode()}
    assert payload["secrets_included"] is False
    assert payload["tables"]["secrets"] == []
    saved = payload["tables"]["mcp_connections"][0]["data"]
    assert "secret_id" not in saved
    assert saved == {
        "runtime": {"driver": "oci"},
        "secret_required": True,
        "state": "needs_configuration",
        "enabled": False,
    }
    services = [(service, path) for service, path, _ in calls]
    assert ("execution", "/snapshot") in services
    assert ("mcp", "/snapshot") in services
    assert ("manager", "/v1/snapshot") in services


def test_create_rejects_oversized_database_and_artifacts(data_dirs, monkeypatch):
    _data, _keys, artifacts = data_dirs

    async def fake_runner(_service, _path, _payload=None):
        return {}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    monkeypatch.setattr(backup, "MAX_SIZE", 1024)
    db = FakeDb(scalar=lambda q: 1 if "count" in str(q).lower() else None)
    with pytest.raises(ValueError, match="256MB"):
        asyncio.run(backup.create(db, PASSWORD))
    (artifacts / "big.bin").write_bytes(b"x" * 2000)
    db = FakeDb(scalar=lambda q: 0 if "count" in str(q).lower() else None)
    with pytest.raises(ValueError, match="256MB"):
        asyncio.run(backup.create(db, PASSWORD))


def test_validate_rejects_wrong_version_schema_and_shape():
    with pytest.raises(ValueError, match="Unsupported backup version"):
        backup.validate(_archive(version=9), PASSWORD)
    with pytest.raises(ValueError, match="Unsupported backup version"):
        backup.validate(_archive(schema="9999"), PASSWORD)

    tables = _tables()
    del tables["runs"]
    with pytest.raises(ValueError, match="Schema mismatch"):
        backup.validate(_archive(tables), PASSWORD)


def test_validate_backfills_legacy_tables_and_marks_oauth_connections():
    tables = _tables()
    del tables["login_events"]
    payload = backup.validate(_archive(tables, schema="0001"), PASSWORD)
    assert payload["tables"]["login_events"] == []

    legacy = _tables()
    del legacy["projects"]
    del legacy["memory_links"]
    del legacy["mcp_auth_states"]
    legacy_payload = backup.validate(_archive(legacy), PASSWORD)
    assert legacy_payload["tables"]["projects"] == []
    assert legacy_payload["tables"]["memory_links"] == []
    assert legacy_payload["tables"]["mcp_auth_states"] == []

    tables = _tables()
    tables["mcp_connections"] = [
        {
            "id": "c1",
            "data": {
                "oauth_registration": {"client_id": "abc"},
                "enabled": True,
                "state": "connected",
            },
        },
        {
            "id": "c2",
            "data": {
                "authorization_required": True,
                "enabled": True,
                "state": "connected",
            },
        },
    ]
    payload = backup.validate(_archive(tables), PASSWORD)
    for conn in payload["tables"]["mcp_connections"]:
        data = conn["data"]
        assert data["authorization_required"] is True
        assert data["state"] == "needs_authorization"
        assert data["enabled"] is False


def test_validate_rejects_invalid_artifact_names(data_dirs):
    tables = _tables()
    with pytest.raises(ValueError):
        backup.validate(
            _archive(tables, artifacts={"not-a-uuid": base64.b64encode(b"x").decode()}),
            PASSWORD,
        )


def test_restore_happy_path_replaces_artifacts_and_cleans_journal(data_dirs, monkeypatch):
    data, keys, artifacts = data_dirs
    (artifacts / "old.txt").write_text("old artifact")
    calls = []

    async def fake_runner(service, path, payload=None):
        calls.append((service, path, payload))
        return {"service": service, "path": path}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    engine = FakeEngine()
    monkeypatch.setattr(backup, "engine", engine)
    db = FakeDb()
    raw = _archive()
    result = asyncio.run(backup.restore(db, raw, PASSWORD))
    assert result == {"ok": True, "relogin_required": True}
    assert db.rolled_back == 1
    assert engine.executed  # tables were cleared/inserted
    assert (artifacts / "old.txt").exists() is False
    assert not (data / "restore-journal.json").exists()
    assert not (keys / "restore-passphrase").exists()
    assert (data / "restore-rollback.mix").exists()
    paths = [(service, path) for service, path, _ in calls]
    assert ("execution", "/restore-snapshot") in paths
    assert ("mcp", "/restore-snapshot") in paths
    assert ("manager", "/v1/restore-snapshot") in paths


def test_restore_recovering_skips_rollback_archive(data_dirs, monkeypatch):
    data, keys, _artifacts = data_dirs
    calls = []

    async def fake_runner(service, path, payload=None):
        calls.append((service, path))
        return {}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    monkeypatch.setattr(backup, "engine", FakeEngine())
    (data / "restore-journal.json").write_text("{}")
    result = asyncio.run(backup.restore(FakeDb(), _archive(), PASSWORD, recovering=True))
    assert result["ok"] is True
    assert not (data / "restore-rollback.mix").exists()
    assert not (keys / "restore-passphrase").exists()


def test_restore_rolls_back_runner_when_later_runner_write_fails(data_dirs, monkeypatch):
    data, keys, _artifacts = data_dirs
    calls = []
    fail_once = {"failed": False}

    async def fake_runner(service, path, payload=None):
        calls.append((service, path))
        if path == "/restore-snapshot" and service == "mcp" and not fail_once["failed"]:
            fail_once["failed"] = True
            raise RuntimeError("runner down")
        return {}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    monkeypatch.setattr(backup, "engine", FakeEngine())
    with pytest.raises(RuntimeError):
        asyncio.run(backup.restore(FakeDb(), _archive(), PASSWORD))
    # Rollback replays the pre-restore snapshots captured before the writes.
    paths = [(service, path) for service, path in calls]
    assert paths.count(("execution", "/restore-snapshot")) == 2
    assert paths.count(("mcp", "/restore-snapshot")) == 2
    assert not (data / "restore-journal.json").exists()
    assert not (keys / "restore-passphrase").exists()


def test_restore_raises_manual_recovery_error_when_runner_rollback_fails(data_dirs, monkeypatch):
    data, keys, _artifacts = data_dirs

    restore_calls = {"execution": 0}

    async def fake_runner(service, path, payload=None):
        if path == "/restore-snapshot" and service == "mcp":
            raise RuntimeError("runner unavailable")
        if path == "/restore-snapshot" and service == "execution":
            restore_calls["execution"] += 1
            if restore_calls["execution"] >= 2:
                raise RuntimeError("rollback failed")
        return {}

    monkeypatch.setattr(backup, "runner_request", fake_runner)
    monkeypatch.setattr(backup, "engine", FakeEngine())
    with pytest.raises(ValueError, match="手動復旧"):
        asyncio.run(backup.restore(FakeDb(), _archive(), PASSWORD))
    assert (data / "restore-journal.json").exists()
    assert (keys / "restore-passphrase").exists()


def test_recover_interrupted_no_journal_is_a_noop(data_dirs):
    backup.ACTIVE = False
    asyncio.run(backup.recover_interrupted())
    assert backup.ACTIVE is False


def test_recover_interrupted_quarantines_broken_journal(data_dirs, monkeypatch):
    data, _keys, _artifacts = data_dirs
    (data / "restore-journal.json").write_text("{}")
    # No rollback archive or passphrase: recovery must fail and quarantine.
    asyncio.run(backup.recover_interrupted())
    assert backup.ACTIVE is False
    assert not (data / "restore-journal.json").exists()
    assert list(data.glob("restore-journal-*.json"))
