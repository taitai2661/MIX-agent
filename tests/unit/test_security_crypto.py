"""Docker-free unit coverage for auth/security.py (password, secrets, sessions)."""

from __future__ import annotations

import base64
from datetime import UTC, datetime, timedelta

import pytest
from cryptography.exceptions import InvalidTag
from fastapi import HTTPException
from mix_agent.auth import security
from mix_agent.db.models import AttemptCounter, Secret, Session


class FakeResponse:
    def __init__(self):
        self.cookies = {}

    def set_cookie(self, name, value, **kwargs):
        self.cookies[name] = (value, kwargs)


class FakeDb:
    def __init__(self):
        self.rows = {}
        self.added = []
        self.deleted = []
        self.flushed = 0
        self.commits = 0
        self.fail = False
        self.rowcount = 3

    def get(self, model, key):
        if self.fail:
            raise RuntimeError("db unavailable")
        return self.rows.get((model, key))

    def add(self, row):
        self.added.append(row)
        if isinstance(row, Secret):
            row.id = row.id or "secret-new"

    def delete(self, row):
        self.deleted.append(row)
        for key, value in list(self.rows.items()):
            if value is row:
                self.rows.pop(key)

    def flush(self):
        self.flushed += 1

    def commit(self):
        if self.fail:
            raise RuntimeError("db unavailable")
        self.commits += 1

    def execute(self, _statement):
        if self.fail:
            raise RuntimeError("db unavailable")

        class Result:
            rowcount = self.rowcount

        return Result()


class FakeRequest:
    def __init__(self, method="GET", cookies=None, headers=None):
        self.method = method
        self.cookies = cookies or {}
        self.headers = headers or {}


class User:
    def __init__(self, password_hash):
        self.password_hash = password_hash


@pytest.fixture
def key_dir(tmp_path, monkeypatch):
    (tmp_path / "master.key").write_bytes(b"k" * 32)
    monkeypatch.setattr(security.config, "KEYS", tmp_path)
    monkeypatch.setattr(security, "KEY_RING", {})
    yield tmp_path
    monkeypatch.setattr(security, "KEY_RING", {})


def test_verify_password_accepts_correct_and_rejects_bad_hashes():
    hashed = security.passwords.hash("correct horse")
    assert security.verify_password(User(hashed), "correct horse") is True
    assert security.verify_password(User(hashed), "wrong") is False
    assert security.verify_password(User("not-an-argon2-hash"), "anything") is False
    assert security.verify_password(User(None), "anything") is False


def test_session_csrf_is_long_and_unique():
    first = security.new_session_csrf()
    second = security.new_session_csrf()
    assert len(first) >= 32 and first != second


def test_encrypt_decrypt_reject_wrong_purpose(key_dir):
    item = security.encrypt("top-secret", "provider")
    assert security.decrypt(item) == "top-secret"
    tampered = dict(item)
    tampered["purpose"] = "other"
    with pytest.raises(InvalidTag):
        security.decrypt(tampered)
    tampered = dict(item)
    tampered["ciphertext"] = base64.b64encode(b"x" * 32).decode()
    with pytest.raises(InvalidTag):
        security.decrypt(tampered)


def test_store_secret_rotates_in_place_when_owner_matches(key_dir):
    db = FakeDb()
    existing = Secret(id="secret-1", owner_id="owner-a", data={})
    db.rows[(Secret, "secret-1")] = existing
    returned = security.store_secret(db, "owner-a", "value", "provider", previous_id="secret-1")
    assert returned == "secret-1"
    assert db.added == []
    assert db.flushed == 1
    assert security.decrypt(existing.data) == "value"


def test_store_secret_ignores_previous_secret_of_another_owner(key_dir):
    db = FakeDb()
    foreign = Secret(id="secret-1", owner_id="owner-b", data={})
    db.rows[(Secret, "secret-1")] = foreign
    returned = security.store_secret(db, "owner-a", "value", "provider", previous_id="secret-1")
    assert returned == "secret-new"
    assert len(db.added) == 1
    assert security.decrypt(db.added[0].data) == "value"


def test_store_optional_secret_clears_previous_secret(key_dir):
    db = FakeDb()
    old = Secret(id="secret-1", owner_id="owner-a", data={})
    db.rows[(Secret, "secret-1")] = old
    assert security.store_optional_secret(db, "owner-a", None, "provider", previous_id="secret-1") is None
    assert db.deleted == [old]
    assert security.store_optional_secret(db, "owner-a", None, "provider", previous_id="missing") is None
    # foreign secret is not deleted
    other = Secret(id="secret-2", owner_id="owner-b", data={})
    db.rows[(Secret, "secret-2")] = other
    security.store_optional_secret(db, "owner-a", None, "provider", previous_id="secret-2")
    assert other not in db.deleted


def test_store_optional_secret_writes_when_value_present(key_dir):
    db = FakeDb()
    assert security.store_optional_secret(db, "owner-a", "value", "provider") == "secret-new"
    assert len(db.added) == 1


def test_read_secret_returns_empty_for_missing_ids(key_dir):
    db = FakeDb()
    assert security.read_secret(db, None) == ""
    assert security.read_secret(db, "missing") == ""
    item = security.encrypt("value", "provider")
    row = Secret(id="secret-1", owner_id="owner-a", data=item)
    db.rows[(Secret, "secret-1")] = row
    assert security.read_secret(db, "secret-1") == "value"


def test_new_session_sets_cookie_and_persists_hashed_token():
    import hashlib

    db = FakeDb()
    response = FakeResponse()
    row = security.new_session(db, "owner-a", response)
    assert row.owner_id == "owner-a"
    assert len(row.id) == 64
    assert row.expires > security.now() + timedelta(days=6)
    assert db.added == [row]
    token, kwargs = response.cookies["mix_session"]
    assert hashlib.sha256(token.encode()).hexdigest() == row.id
    assert kwargs["httponly"] is True
    assert kwargs["samesite"] == "strict"
    assert kwargs["max_age"] == 604800


def test_authenticate_accepts_valid_session_and_enforces_csrf():
    import hashlib

    token = "session-token"
    row = Session(
        id=hashlib.sha256(token.encode()).hexdigest(),
        owner_id="owner-a",
        csrf="csrf-token",
        expires=datetime.now(UTC) + timedelta(days=1),
    )
    db = FakeDb()
    db.rows[(Session, row.id)] = row
    assert security.authenticate(FakeRequest(cookies={"mix_session": token}), db) is row
    assert (
        security.authenticate(
            FakeRequest(
                method="POST", cookies={"mix_session": token}, headers={"x-csrf-token": "csrf-token"}
            ),
            db,
        )
        is row
    )
    with pytest.raises(HTTPException) as exc:
        security.authenticate(FakeRequest(method="POST", cookies={"mix_session": token}), db)
    assert exc.value.status_code == 403
    with pytest.raises(HTTPException) as exc:
        security.authenticate(
            FakeRequest(method="POST", cookies={"mix_session": token}, headers={"x-csrf-token": "日本語"}), db
        )
    assert exc.value.status_code == 403


def test_authenticate_rejects_missing_or_expired_session():
    db = FakeDb()
    with pytest.raises(HTTPException) as exc:
        security.authenticate(FakeRequest(), db)
    assert exc.value.status_code == 401
    token = "expired-token"
    import hashlib

    row = Session(
        id=hashlib.sha256(token.encode()).hexdigest(),
        owner_id="owner-a",
        csrf="csrf",
        expires=datetime.now(UTC) - timedelta(seconds=1),
    )
    db.rows[(Session, row.id)] = row
    with pytest.raises(HTTPException) as exc:
        security.authenticate(FakeRequest(cookies={"mix_session": token}), db)
    assert exc.value.status_code == 401


def test_purge_expired_sessions_and_attempts_return_rowcount():
    db = FakeDb()
    assert security.purge_expired_sessions(db) == 3
    assert security.purge_expired_attempts(db, window_seconds=60) == 3
    db.fail = True
    with pytest.raises(RuntimeError):
        security.purge_expired_sessions(db)
    with pytest.raises(RuntimeError):
        security.purge_expired_attempts(db)


def test_db_attempt_failure_degrades_to_no_throttle(monkeypatch):
    monkeypatch.setattr(security, "SessionLocal", lambda: (_ for _ in ()).throw(RuntimeError("down")))
    assert security._db_attempt("login:k", 1, 60, record=True) is False
    assert security._db_attempt("login:k", 1, 60, record=False) is False
    security._db_clear("login:k")  # must not raise


def test_db_clear_deletes_existing_row(monkeypatch):
    row = AttemptCounter(id=security._counter_id("login:row"), count=1, window_start=datetime.now(UTC))
    db = FakeDb()
    db.rows[(AttemptCounter, row.id)] = row

    class Ctx:
        def __enter__(self):
            return db

        def __exit__(self, *_exc):
            return False

    monkeypatch.setattr(security, "SessionLocal", lambda: Ctx())
    security._db_clear("login:row")
    assert db.commits == 1
    assert row in db.deleted
