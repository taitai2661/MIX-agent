"""Encrypted, bounded backups. Validate first, retain rollback copies until commit."""

import asyncio
import base64
import hashlib
import json
import os
from datetime import datetime
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt
from mix_agent import config, egress_policy
from mix_agent.auth.security import decrypt, encrypt
from mix_agent.db.models import Base, MCPConnection, Run, ScheduledRun
from mix_agent.db.session import engine
from mix_agent.runs.state import NON_TERMINAL_STATES
from mix_agent.tools.execute import runner_request
from sqlalchemy import DateTime, func, select

ACTIVE = False
LOCK = asyncio.Lock()
MAGIC = b"MIXBACKUP1\n"
MAX_SIZE = 256 * 1024 * 1024


def seal(payload, password):
    salt, nonce = os.urandom(16), os.urandom(12)
    key = Scrypt(salt=salt, length=32, n=2**15, r=8, p=1).derive(password.encode())
    return MAGIC + salt + nonce + AESGCM(key).encrypt(nonce, payload, MAGIC)


def unseal(raw, password):
    if len(raw) > MAX_SIZE or not raw.startswith(MAGIC):
        raise ValueError("Invalid backup file")
    offset = len(MAGIC)
    salt, nonce = raw[offset : offset + 16], raw[offset + 16 : offset + 28]
    key = Scrypt(salt=salt, length=32, n=2**15, r=8, p=1).derive(password.encode())
    return AESGCM(key).decrypt(nonce, raw[offset + 28 :], MAGIC)


def check_idle(db):
    if db.scalar(select(Run.id).where(Run.status.in_(NON_TERMINAL_STATES))):
        raise ValueError("すべての実行を停止してからバックアップしてください")
    if db.scalar(select(ScheduledRun.id).where(ScheduledRun.status.in_(["pending", "running", "retrying"]))):
        raise ValueError("待機中または再試行待ちの定期実行を停止してからバックアップしてください")


async def create(db, password):
    check_idle(db)
    workspace = await runner_request("execution", "/snapshot", {})
    mcp = await runner_request("mcp", "/snapshot", {})
    managed_ids = [
        row.id
        for row in db.scalars(select(MCPConnection))
        if row.data.get("runtime", {}).get("driver") in ("oci", "npm", "pypi")
    ]
    managed_mcp = (
        await runner_request("manager", "/v1/snapshot", {"resource_ids": managed_ids})
        if managed_ids
        else {"volumes": {}}
    )
    tables = {}
    # AESGCM needs the whole plaintext in memory, so a database bigger than
    # the cap would be an out-of-memory crash rather than a readable error.
    # Count first and refuse early: twenty cheap counts are a far better
    # trade than materialising a multi-gigabyte dump.
    row_total = 0
    for table in Base.metadata.sorted_tables:
        row_total += db.scalar(select(func.count()).select_from(table)) or 0
    # ~512 bytes per row is a deliberately generous estimate; a row holds a
    # JSONB document, so the real average is larger.
    if row_total * 512 > MAX_SIZE * 3 // 4:
        raise ValueError("初期版のバックアップ上限は256MBです")
    for table in Base.metadata.sorted_tables:
        # `yield_per` lets the driver fetch rows in batches instead of
        # materialising the whole table in one result set.
        rows = [dict(row) for row in db.execute(select(table).execution_options(yield_per=1000)).mappings()]
        if table.name in ("secrets", "mcp_auth_states", "sessions"):
            rows = []
        for row in rows:
            data = row.get("data")
            if isinstance(data, dict):
                had_secret = any(key.endswith("secret_id") and value for key, value in data.items())
                row["data"] = {key: value for key, value in data.items() if not key.endswith("secret_id")}
                if table.name == "mcp_connections" and had_secret:
                    row["data"]["secret_required"] = True
                    row["data"]["state"] = "needs_configuration"
                    row["data"]["enabled"] = False
        tables[table.name] = rows
    files = {}
    # Fail before reading every artifact into memory: base64 adds ~33%, so a
    # directory slightly below MAX_SIZE already builds an over-limit payload
    # after hundreds of files have been slurped.
    artifact_bytes = sum(
        file.stat().st_size for file in config.ARTIFACTS.iterdir() if file.is_file() and not file.is_symlink()
    )
    if artifact_bytes > MAX_SIZE * 3 // 4:
        raise ValueError("初期版のバックアップ上限は256MBです")
    for file in config.ARTIFACTS.iterdir():
        if file.is_file() and not file.is_symlink():
            files[file.name] = base64.b64encode(file.read_bytes()).decode()
    payload = json.dumps(
        {
            "version": 2,
            "schema": "0010",
            "tables": tables,
            "artifacts": files,
            "workspace": workspace,
            "mcp_shared": mcp,
            "mcp_volumes": managed_mcp,
            "secrets_included": False,
        },
        default=lambda x: x.isoformat() if isinstance(x, datetime) else str(x),
    ).encode()
    if len(payload) > MAX_SIZE - 100:
        raise ValueError("初期版のバックアップ上限は256MBです")
    return seal(payload, password)


def validate(raw, password):
    payload = json.loads(unseal(raw, password))
    if payload.get("version") not in (1, 2) or payload.get("schema") not in ("0001", "0002", "0010"):
        raise ValueError("Unsupported backup version")
    expected_tables = {t.name for t in Base.metadata.sorted_tables}
    backup_tables = set(payload["tables"])
    if payload.get("schema") == "0001" and backup_tables == expected_tables - {"login_events"}:
        payload["tables"]["login_events"] = []
    for missing in expected_tables - set(payload["tables"]):
        # Older archives predate these tables (0025 added `memory_links`):
        # a missing table means "no rows", not "wrong database".
        if missing in ("mcp_auth_states", "projects", "memory_links"):
            payload["tables"][missing] = []
    if set(payload["tables"]) != expected_tables:
        raise ValueError("Schema mismatch")
    # Secrets and transient OAuth state are never accepted from a backup,
    # including legacy archives that contained encrypted Secret rows.
    payload["tables"]["secrets"] = []
    payload["tables"]["mcp_auth_states"] = []
    payload["tables"]["sessions"] = []
    for row in payload["tables"]["mcp_connections"]:
        data = row["data"]
        had_secret = any(key.endswith("secret_id") and value for key, value in data.items())
        row["data"] = {key: value for key, value in data.items() if not key.endswith("secret_id")}
        if had_secret or data.get("secret_required"):
            row["data"].update(secret_required=True, state="needs_configuration", enabled=False)
        elif data.get("oauth_registration") or data.get("authorization_required"):
            row["data"].update(authorization_required=True, state="needs_authorization", enabled=False)
    payload.setdefault("mcp_volumes", {"volumes": {}})
    from uuid import UUID

    for name, content in payload["artifacts"].items():
        UUID(name)
        base64.b64decode(content, validate=True)
    for row in payload["tables"]["artifacts"]:
        raw_file = base64.b64decode(payload["artifacts"][row["id"]])
        if hashlib.sha256(raw_file).hexdigest() != row["data"]["sha256"]:
            raise ValueError("Artifact checksum mismatch")
    if len(payload["tables"]["users"]) != 1:
        raise ValueError("Backup must contain exactly one administrator")
    if any(r["status"] in NON_TERMINAL_STATES for r in payload["tables"]["runs"]):
        raise ValueError("Backup contains active runs")
    return payload


async def restore(db, raw, password, recovering=False):
    check_idle(db)
    payload = validate(raw, password)
    await runner_request("execution", "/validate-snapshot", payload["workspace"])
    await runner_request("mcp", "/validate-snapshot", payload["mcp_shared"])
    await runner_request("manager", "/v1/validate-snapshot", payload["mcp_volumes"])
    journal = config.DATA / "restore-journal.json"
    recovery_key = config.KEYS / "restore-passphrase"
    if not recovering:
        rollback_blob = await create(db, password)
        (config.DATA / "restore-rollback.mix").write_bytes(rollback_blob)
        # Crash recovery needs the passphrase, but the data volume alone must
        # not contain it in clear text next to the rollback archive. Encrypt it
        # with the master key (stored in the separate keys volume).
        recovery_key.write_text(
            json.dumps(encrypt(password, "restore-recovery"), ensure_ascii=False),
            encoding="utf-8",
        )
        recovery_key.chmod(0o600)
        journal.write_text(json.dumps({"phase": "restoring"}))
    old_workspace = await runner_request("execution", "/snapshot", {})
    old_mcp = await runner_request("mcp", "/snapshot", {})
    managed_ids = [
        row.id
        for row in db.scalars(select(MCPConnection))
        if row.data.get("runtime", {}).get("driver") in ("oci", "npm", "pypi")
    ]
    old_managed = (
        await runner_request("manager", "/v1/snapshot", {"resource_ids": managed_ids})
        if managed_ids
        else {"volumes": {}}
    )
    stage = config.DATA / ("restore-" + str(uuid4()))
    stage.mkdir()
    for name, content in payload["artifacts"].items():
        (stage / name).write_bytes(base64.b64decode(content))
    previous = config.DATA / ("rollback-" + str(uuid4()))
    swapped = False
    moved_original = False
    # Count each runner that may have been mutated. A failure after the first
    # call must still roll back the runners already touched; the old code only
    # set a flag after all three succeeded and therefore deleted the recovery
    # journal while the workspace was already half-restored.
    runner_writes = 0
    db_swapped = False
    try:
        # Pre-validation already ran (validate() checksums + runner
        # /validate-snapshot above, artifacts staged to disk). Apply in
        # runner -> DB -> files order so each step can be unwound.
        await runner_request("execution", "/restore-snapshot", payload["workspace"])
        runner_writes += 1
        await runner_request("mcp", "/restore-snapshot", payload["mcp_shared"])
        runner_writes += 1
        await runner_request("manager", "/v1/restore-snapshot", payload["mcp_volumes"])
        runner_writes += 1
        # One transaction for all database tables, separate from the
        # filesystem rename so a file error cannot leave a half-committed DB.
        db.rollback()
        with engine.begin() as conn:
            for table in reversed(Base.metadata.sorted_tables):
                conn.execute(table.delete())
            for table in Base.metadata.sorted_tables:
                rows = payload["tables"][table.name]
                if table.name == "sessions":
                    rows = []  # Require login with restored administrator credentials.
                for row in rows:
                    for column in table.columns:
                        if isinstance(column.type, DateTime) and row.get(column.name):
                            row[column.name] = datetime.fromisoformat(row[column.name])
                if rows:
                    conn.execute(table.insert(), rows)
        db_swapped = True
        config.ARTIFACTS.rename(previous)
        moved_original = True
        stage.rename(config.ARTIFACTS)
        swapped = True
    except BaseException as exc:  # noqa: BLE001 - intentionally classified; never leak raw details
        if swapped:
            try:
                config.ARTIFACTS.rename(stage)
            except OSError:
                pass
        if moved_original:
            try:
                previous.rename(config.ARTIFACTS)
            except OSError:
                pass
        # Keep the encrypted rollback archive for recovery even if a runner is unavailable.
        if runner_writes or db_swapped:
            try:
                await runner_request("execution", "/restore-snapshot", old_workspace)
                await runner_request("mcp", "/restore-snapshot", old_mcp)
                await runner_request("manager", "/v1/restore-snapshot", old_managed)
                # The runner snapshots are back to their pre-restore state. That
                # is only a complete rollback when the database was not swapped
                # yet; otherwise startup recovery must still replay the rollback
                # archive, so keep the journal + key in place.
                if not db_swapped:
                    journal.unlink(missing_ok=True)
                    recovery_key.unlink(missing_ok=True)
            except Exception:  # noqa: BLE001 - intentionally classified; never leak raw details
                # Runner rollback failed after the DB was (maybe) swapped:
                # the journal + rollback archive are kept and the operator
                # must recover manually. Surface the inconsistency explicitly.
                raise ValueError(
                    "復元に失敗し、Runner/DBの状態が不整合の可能性があります。"
                    "退避データから手動復旧してください。"
                ) from exc
        else:
            try:
                journal.unlink(missing_ok=True)
                recovery_key.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    # Keep previous artifacts for operator recovery. Do not erase automatically.
    setting = payload["tables"]["app_settings"]
    setting_data = setting[0]["data"] if setting else {}
    domains = setting_data.get("allowed_domains", [])
    mode = setting_data.get("network_mode")
    dns_filter = setting_data.get("dns_filter")
    # The database swap is durable now. A policy-file failure must not leave
    # the recovery journal behind (the next boot would re-apply the rollback);
    # startup reconciles the file from the restored settings.
    egress_policy.write_policy_best_effort(domains, mode, dns_filter)
    journal.unlink(missing_ok=True)
    recovery_key.unlink(missing_ok=True)
    return {"ok": True, "relogin_required": True}


async def recover_interrupted():
    global ACTIVE
    journal = config.DATA / "restore-journal.json"
    if not journal.exists():
        return
    ACTIVE = True
    import logging

    logger = logging.getLogger(__name__)
    try:
        from mix_agent.db.session import SessionLocal

        recovery_key = config.KEYS / "restore-passphrase"
        raw_key = recovery_key.read_text(encoding="utf-8")
        try:
            password = decrypt(json.loads(raw_key))
        except (json.JSONDecodeError, KeyError, TypeError, ValueError, InvalidTag):
            # A journal written by an older version stored the passphrase in
            # clear text. Keep that one recovery path working across the
            # upgrade; new journals are always the encrypted form.
            password = raw_key
        with SessionLocal() as db:
            await restore(
                db,
                (config.DATA / "restore-rollback.mix").read_bytes(),
                password,
                recovering=True,
            )
    except Exception:
        # A damaged journal, missing rollback archive, or wrong passphrase key
        # must never brick the server. Quarantine the recovery inputs and boot
        # into a degraded-but-operational state; an operator can inspect them.
        logger.exception("startup recovery failed; quarantining restore journal")
        quarantine = config.DATA / ("restore-journal-" + str(uuid4()) + ".json")
        try:
            journal.rename(quarantine)
        except OSError:
            logger.exception("failed to quarantine restore journal")
    finally:
        ACTIVE = False
