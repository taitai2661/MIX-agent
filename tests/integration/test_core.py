import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from mix_agent.db.models import (
    Approval,
    Artifact,
    Conversation,
    Event,
    MemoryProcessingJob,
    Message,
    Model,
    Permission,
    Provider,
    Run,
    RunCheckpoint,
    ToolCall,
    User,
    uid,
)
from mix_agent.db.session import SessionLocal
from mix_agent.runs import engine, engine_provider, engine_support, engine_tools
from mix_agent.tools.execute import save_text_artifact
from mix_agent.tools.registry import BUILTINS, call_scope, fingerprint, permission
from sqlalchemy import select


def make_run(tool_name="write_file", mode="agent"):
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        conversation = Conversation(owner_id=owner, data={"title": "Test"})
        db.add(conversation)
        db.flush()
        tool = next(t for t in BUILTINS if t["id"] == tool_name)
        run = Run(
            owner_id=owner,
            conversation_id=conversation.id,
            request_key=uid(),
            data={
                "snapshot": {
                    "mode": mode,
                    "model_id": "fake",
                    "provider": {"kind": "compatible"},
                    "tool_ids": [tool_name],
                    "tools": [tool],
                },
                "history": [{"role": "user", "content": "Do the test"}],
            },
        )
        db.add(run)
        db.commit()
        return run.id, tool


def test_purge_temporary_run_removes_local_records():
    from mix_agent.storage.cleanup import purge_temporary_run

    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        conversation = Conversation(owner_id=owner, data={"title": "Temporary"})
        db.add(conversation)
        db.flush()
        run = Run(
            owner_id=owner,
            conversation_id=conversation.id,
            request_key=uid(),
            data={"temporary_mode": True, "temporary_conversation": True},
        )
        db.add(run)
        db.flush()
        db.add(
            Message(
                owner_id=owner,
                conversation_id=conversation.id,
                data={"run_id": run.id, "role": "user", "content": "hello"},
            )
        )
        db.commit()

        purge_temporary_run(db, run)
        db.commit()

        assert db.get(Run, run.id) is None


def test_purge_conversation_removes_run_children():
    from mix_agent.storage.cleanup import purge_conversation

    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        conversation = Conversation(owner_id=owner, data={"title": "Permanent"})
        db.add(conversation)
        db.flush()
        run = Run(
            owner_id=owner,
            conversation_id=conversation.id,
            request_key=uid(),
            status="completed",
            data={},
        )
        db.add(run)
        db.flush()
        # Every completed Run gets a MemoryProcessingJob; a checkpoint may also
        # exist. Both have a plain FK to runs.id, so omitting them made the
        # purge fail with an IntegrityError at flush().
        db.add(MemoryProcessingJob(owner_id=owner, run_id=run.id, status="completed", data={}))
        db.add(RunCheckpoint(owner_id=owner, run_id=run.id, step=1, tool_count=0, data={}))
        db.commit()

        purge_conversation(db, conversation)
        db.commit()

        assert db.get(Run, run.id) is None
        assert db.scalar(select(MemoryProcessingJob).where(MemoryProcessingJob.run_id == run.id)) is None
        assert db.scalar(select(RunCheckpoint).where(RunCheckpoint.run_id == run.id)) is None
        assert db.get(Conversation, conversation.id) is None


def test_text_artifact_validation_and_metadata(tmp_path, monkeypatch):
    from mix_agent import config

    monkeypatch.setattr(config, "ARTIFACTS", tmp_path)
    with SessionLocal() as db:
        owner = uid()
        artifact = save_text_artifact(db, owner, "watermark-poster.html", "text/html", "<h1>Hello</h1>")
        db.commit()
        assert artifact["name"] == "watermark-poster.html"
        assert artifact["mime"] == "text/html"
        assert artifact["size"] == len(b"<h1>Hello</h1>")
        assert (tmp_path / artifact["artifact_id"]).read_text() == "<h1>Hello</h1>"
        for name in ("../escape.html", "nested/file.html", "", "bad<script>.html"):
            with pytest.raises(ValueError):
                save_text_artifact(db, owner, name, "text/html", "x")
        with pytest.raises(ValueError):
            save_text_artifact(db, owner, "empty.html", "text/html", "")
        with pytest.raises(ValueError):
            save_text_artifact(db, owner, "large.html", "text/html", "x" * (1024 * 1024 + 1))


def test_agent_plan_tracks_pending_and_post_change_verification(signed):
    run_id, _ = make_run(mode="agent")
    tools = {tool["id"]: tool for tool in BUILTINS}
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        calls = []
        for index, (name, result) in enumerate(
            [
                (
                    "update_plan",
                    {"steps": ["編集", "検証"], "pending": ["編集", "検証"], "verification": "変更前の確認"},
                ),
                ("write_file", {"ok": True}),
                ("read_file", {"text": "verified"}),
                (
                    "update_plan",
                    {"steps": ["編集", "検証"], "pending": [], "verification": "変更後のファイルを確認"},
                ),
            ]
        ):
            tool = tools[name]
            call = ToolCall(
                owner_id=run.owner_id,
                run_id=run.id,
                data={
                    "tool_id": name,
                    "name": name,
                    "risk": tool["risk"],
                    "provider_call_id": f"plan-{index}",
                    "arguments": {},
                },
            )
            db.add(call)
            db.flush()
            engine.complete_tool_call(db, run, call, tool, result)
            calls.append(call)
            if index == 1:
                assert run.data["agent_plan"]["verification"] == ""
        assert run.data["task_state"]["pending"] == []
        assert engine_support.agent_completion_issue(run, calls) is None


class FakeAdapter:
    def __init__(self, *_):
        pass

    async def stream(self, model, history, tools, mode, settings):
        if history[-1]["role"] == "tool":
            yield {"kind": "text", "text": "Done"}
            yield {
                "kind": "response",
                "message": {"role": "assistant", "content": "Done"},
                "tool_calls": [],
            }
        else:
            name = tools[0]["model_name"]
            yield {
                "kind": "response",
                "message": {"role": "assistant", "content": "I will use a tool"},
                "tool_calls": [
                    {
                        "id": "c1",
                        "name": name,
                        "arguments": {"path": "hello.txt", "content": "hello"},
                    }
                ],
            }


async def test_agent_does_not_complete_while_plan_has_pending_work(signed, monkeypatch):
    run_id, _ = make_run(mode="agent")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        run.data = {**run.data, "agent_plan": {"steps": ["検証"], "pending": ["検証"], "verification": ""}}
        db.commit()

    class PrematureAdapter:
        def __init__(self, *_):
            pass

        async def stream(self, model, history, tools, mode, settings):
            yield {"kind": "response", "message": {"role": "assistant", "content": "完了しました。"}}

    monkeypatch.setattr(engine_provider, "Adapter", PrematureAdapter)
    await engine.drive(run_id)
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        assert run.status == "interrupted"
        assert "検証" in run.data["reason"]
        assert run.data["agent_completion_repairs"] == 1
        answer = db.scalar(select(Message).where(Message.conversation_id == run.conversation_id))
        assert answer is not None
        assert answer.data["content"] == "完了しました。"
        assert run.data["answer_evaluation"]["status"] == "needs_review"


@pytest.mark.parametrize("mode", ["chat", "thinking", "agent"])
async def test_approval_resume_and_no_double_execution(signed, monkeypatch, mode):
    run_id, _ = make_run(mode=mode)
    monkeypatch.setattr(engine_provider, "Adapter", FakeAdapter)
    executions = []

    async def execute(*args):
        executions.append(args[-1])
        return {"ok": True}

    monkeypatch.setattr(engine_tools, "execute", execute)
    await engine.drive(run_id)
    with SessionLocal() as db:
        assert db.get(Run, run_id).status == "waiting_approval"
        approval = db.scalar(select(Approval).where(Approval.run_id == run_id))
        approval.status = "once"
        db.commit()
    assert executions == []
    await engine.drive(run_id)
    await engine.drive(run_id)
    assert len(executions) == 1
    with SessionLocal() as db:
        assert db.get(Run, run_id).status == ("interrupted" if mode == "agent" else "completed")


@pytest.mark.parametrize(
    "tool_name,arguments,expected_code",
    [
        ("not_a_real_tool", "{}", "tool_unavailable"),
        ("write_file", "{broken json", "tool_arguments_invalid_json"),
    ],
)
async def test_invalid_model_tool_call_gets_repair_turn_instead_of_failing_run(
    signed,
    monkeypatch,
    tool_name,
    arguments,
    expected_code,
):
    run_id, _ = make_run(tool_name="write_file", mode="chat")
    requests = []

    class InvalidThenAnswerAdapter:
        def __init__(self, *_):
            pass

        async def stream(self, model, history, tools, mode, settings):
            requests.append((history, tools))
            if len(requests) == 1:
                yield {
                    "kind": "response",
                    "message": {"role": "assistant", "content": "Trying a tool"},
                    "tool_calls": [{"id": "bad-call", "name": tool_name, "arguments": arguments}],
                }
            else:
                yield {
                    "kind": "response",
                    "message": {"role": "assistant", "content": "依頼について回答します。"},
                    "tool_calls": [],
                }

    monkeypatch.setattr(engine_provider, "Adapter", InvalidThenAnswerAdapter)
    await engine.drive(run_id)
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        assert run.status == "completed", run.data.get("reason")
        assert len(requests) == 2
        assert any(
            expected_code in item.get("content", "") for item in run.data["history"] if item["role"] == "tool"
        )
        assert not any(
            call.status == "executing"
            for call in db.scalars(select(ToolCall).where(ToolCall.run_id == run_id))
        )
        sequence = list(
            db.scalars(select(Event.sequence).where(Event.run_id == run_id).order_by(Event.sequence))
        )
        assert sequence == list(range(1, len(sequence) + 1))


@pytest.mark.parametrize("mode", ["chat", "thinking", "agent"])
async def test_denied_tool_never_executes(signed, monkeypatch, mode):
    run_id, tool = make_run(mode=mode)
    monkeypatch.setattr(engine_provider, "Adapter", FakeAdapter)

    async def forbidden(*args):
        raise AssertionError("Must not execute")

    monkeypatch.setattr(engine_tools, "execute", forbidden)
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        db.add(
            Permission(
                owner_id=run.owner_id,
                data={
                    "agent_id": "",
                    "tool_id": tool["id"],
                    "tool_version": fingerprint(tool),
                    "scope": call_scope(tool, {}),
                    "permission": "deny",
                },
            )
        )
        db.commit()
    await engine.drive(run_id)
    with SessionLocal() as db:
        assert db.get(Run, run_id).status == ("interrupted" if mode == "agent" else "completed")
        call = db.scalar(select(ToolCall))
        assert "denied" in call.data["result"]["error"]


async def test_safe_tool_calls_share_a_model_turn_and_keep_provider_order(signed, monkeypatch):
    run_id, read_file = make_run(tool_name="read_file")
    search_files = next(tool for tool in BUILTINS if tool["id"] == "search_files")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        snapshot = {
            **run.data["snapshot"],
            "tool_ids": [*run.data["snapshot"]["tool_ids"], "search_files"],
            "tools": [*run.data["snapshot"]["tools"], search_files],
        }
        run.data = {**run.data, "snapshot": snapshot}
        for provider_call_id, tool, arguments in [
            ("first", read_file, {"path": "first.txt"}),
            ("second", search_files, {"query": "second"}),
        ]:
            db.add(
                ToolCall(
                    owner_id=run.owner_id,
                    run_id=run.id,
                    data={
                        "tool_id": tool["id"],
                        "tool_version": fingerprint(tool),
                        "provider_call_id": provider_call_id,
                        "name": tool["model_name"],
                        "arguments": arguments,
                    },
                )
            )
        db.commit()

    class CompleteAfterTools:
        def __init__(self, *_):
            pass

        async def stream(self, *_):
            yield {"kind": "response", "message": {"role": "assistant", "content": "done"}, "tool_calls": []}

    active = 0
    maximum = 0
    # Barrier: neither call may finish until both have started, so the overlap
    # assertion below does not depend on scheduler timing (flaky sleeps).
    entered = 0
    release = asyncio.Event()

    async def delayed_execute(*args):
        nonlocal active, maximum, entered
        active += 1
        maximum = max(maximum, active)
        entered += 1
        if entered == 2:
            release.set()
        await asyncio.wait_for(release.wait(), 5)
        active -= 1
        return {"call": args[-1]}

    monkeypatch.setattr(engine_provider, "Adapter", CompleteAfterTools)
    monkeypatch.setattr(engine_tools, "execute", delayed_execute)
    await engine.drive(run_id)
    assert maximum == 2
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        assert [entry["call_id"] for entry in run.data["history"] if entry["role"] == "tool"] == [
            "first",
            "second",
        ]


async def test_serial_tool_calls_do_not_overlap(signed, monkeypatch):
    run_id, read_file = make_run(tool_name="read_file")
    update_plan = next(tool for tool in BUILTINS if tool["id"] == "update_plan")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        snapshot = {
            **run.data["snapshot"],
            "tool_ids": [*run.data["snapshot"]["tool_ids"], "update_plan"],
            "tools": [*run.data["snapshot"]["tools"], update_plan],
        }
        run.data = {**run.data, "snapshot": snapshot}
        for provider_call_id, tool, arguments in [
            ("read", read_file, {"path": "read.txt"}),
            ("plan", update_plan, {"steps": ["one"]}),
        ]:
            db.add(
                ToolCall(
                    owner_id=run.owner_id,
                    run_id=run.id,
                    data={
                        "tool_id": tool["id"],
                        "tool_version": fingerprint(tool),
                        "provider_call_id": provider_call_id,
                        "name": tool["model_name"],
                        "arguments": arguments,
                    },
                )
            )
        db.commit()

    class CompleteAfterTools:
        def __init__(self, *_):
            pass

        async def stream(self, *_):
            yield {"kind": "response", "message": {"role": "assistant", "content": "done"}, "tool_calls": []}

    active = 0
    maximum = 0

    async def delayed_execute(*_):
        nonlocal active, maximum
        active += 1
        maximum = max(maximum, active)
        await asyncio.sleep(0.01)
        active -= 1
        return {"ok": True}

    monkeypatch.setattr(engine_provider, "Adapter", CompleteAfterTools)
    monkeypatch.setattr(engine_tools, "execute", delayed_execute)
    await engine.drive(run_id)
    assert maximum == 1


def test_memory_revision_restore(signed):
    row = signed.post("/api/v1/memories", json={"content": "日本語を好む"}).json()
    key = row["id"]
    assert signed.patch("/api/v1/memories/" + key, json={"content": "日本語で簡潔に"}).status_code == 200
    revisions = signed.get("/api/v1/memories/" + key + "/revisions").json()
    assert revisions[0]["data"]["previous"]["content"] == "日本語を好む"
    assert signed.delete("/api/v1/memories/" + key).status_code == 200
    # §3: `forget` is a hard delete — the row is gone and only the revision
    # survives, which is what makes the restore below possible.
    deleted = signed.get("/api/v1/memories?q=日本語").json()
    assert deleted == []
    assert signed.post("/api/v1/memories/" + key + "/restore/" + revisions[0]["id"]).status_code == 200
    rows = signed.get("/api/v1/memories?q=日本語").json()
    assert rows[0]["id"] == key
    assert rows[0]["data"]["content"] == "日本語を好む"


def test_memory_recall_ranks_pinned_relevant_entries_and_blocks_secrets(signed):
    pinned = signed.post(
        "/api/v1/memories",
        json={"content": "回答は日本語で簡潔にする", "importance": 5, "pinned": True},
    )
    assert pinned.status_code == 200
    duplicate = signed.post(
        "/api/v1/memories",
        json={"content": "回答は日本語で簡潔にする", "importance": 1},
    )
    assert duplicate.status_code == 200
    assert duplicate.json()["deduplicated"] is True
    signed.post("/api/v1/memories", json={"content": "Pythonでは型ヒントを使う", "importance": 3})
    rows = signed.get("/api/v1/memories?q=日本語の回答").json()
    assert rows[0]["data"]["pinned"] is True
    assert "category" not in rows[0]["data"]
    assert rows[0]["data"]["lifecycle_state"] == "established"
    # The duplicate reinforced the row it already had (§3): the same words
    # arriving again are evidence, so its strength grew past §1's default.
    assert rows[0]["data"]["strength"] > 0.6
    rejected = signed.post("/api/v1/memories", json={"content": "api_key=not-for-memory"})
    assert rejected.status_code == 422


def test_memory_explicit_capture_only_accepts_clear_requests():
    from mix_agent.memory.service import explicit_candidate

    assert explicit_candidate("覚えて: 回答は日本語で簡潔に") == "回答は日本語で簡潔に"
    assert explicit_candidate("回答は日本語で簡潔にするを覚えておいて") == "回答は日本語で簡潔にする"
    assert explicit_candidate("これを覚えて") is None
    assert explicit_candidate("覚えて: api_key=private") is None


def test_web_search_is_allowed_by_default_but_explicit_rules_win(signed):
    run_id, tool = make_run(tool_name="web_search", mode="chat")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        arguments = {"query": "current technology news"}
        assert permission(db, run, tool, arguments) == "allow"

        db.add(
            Permission(
                owner_id=run.owner_id,
                data={
                    "agent_id": "",
                    "tool_id": tool["id"],
                    "tool_version": fingerprint(tool),
                    "scope": call_scope(tool, arguments),
                    "permission": "ask",
                },
            )
        )
        db.commit()
        assert permission(db, run, tool, arguments) == "ask"


def test_every_builtin_declares_a_valid_permission_and_executor(signed):
    """Guard against positional-argument slips in definition().

    ``definition`` takes (name, description, properties, required, permission,
    executor). A single misordered argument silently turns a tool's permission
    into an executor name, which then fails response validation at /tools.
    """
    for tool in BUILTINS:
        assert tool["default_permission"] in {"allow", "ask", "deny"}, tool["id"]
        assert tool["executor_ref"] in {"execution", "builtin", "browser", "mcp"}, tool["id"]
        # risk is derived from the declared permission; keep them consistent so
        # the verification loop cannot treat a persistent write as a read.
        assert tool["risk"] == ("read" if tool["default_permission"] == "allow" else "write"), tool["id"]
    response = signed.get("/api/v1/tools")
    assert response.status_code == 200, response.text
    assert len(response.json()) == len(BUILTINS)


def test_builtin_defaults_follow_the_declared_permission(signed):
    run_id, tool = make_run(tool_name="write_file", mode="agent")
    mcp_tool = {
        "id": "mcp_x",
        "model_name": "mcp_x",
        "description": "MCP tool",
        "source": "mcp",
        "source_ref": "key",
        "executor_ref": "mcp",
        "default_permission": "ask",
        "risk": "external",
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
        "allowed_modes": ["chat", "thinking", "agent"],
    }
    listed = {row["id"]: row for row in signed.get("/api/v1/tools").json()}
    # The Tools screen must report the permission a call actually falls back to.
    assert listed["write_file"]["default_permission"] == "ask"
    assert listed["read_file"]["default_permission"] == "allow"
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        assert tool["default_permission"] == "ask"
        assert permission(db, run, tool, {"path": "x.txt", "content": "x"}) == "ask"
        read_tool = next(t for t in BUILTINS if t["id"] == "read_file")
        run.data["snapshot"]["tool_ids"] = [*run.data["snapshot"]["tool_ids"], "mcp_x", "read_file"]
        run.data["snapshot"]["tools"] = [*run.data["snapshot"]["tools"], mcp_tool, read_tool]
        db.commit()
        assert permission(db, run, mcp_tool, {}) == "ask"
        assert permission(db, run, read_tool, {"path": "x.txt"}) == "allow"


def test_stale_permission_fingerprint_re_asks_instead_of_defaulting_to_allow(signed):
    """A rule pinned to an old definition must not hand the tool its loosest permission."""
    run_id, tool = make_run(tool_name="write_file", mode="agent")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        db.add(
            Permission(
                owner_id=run.owner_id,
                data={
                    "agent_id": "",
                    "tool_id": "write_file",
                    "permission": "deny",
                    "scope": call_scope(tool, {}),
                    "tool_version": "an-older-fingerprint",
                },
            )
        )
        db.commit()
        assert permission(db, run, tool, {"path": "x.txt", "content": "x"}) == "ask"


def test_approval_scope_is_limited_to_the_approved_command(signed):
    """One "always allow" click must not approve every future terminal command."""
    run_id, tool = make_run(tool_name="run_terminal", mode="chat")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        approved = {"command": "echo hi"}
        db.add(
            Permission(
                owner_id=run.owner_id,
                data={
                    "agent_id": "",
                    "tool_id": tool["id"],
                    "tool_version": fingerprint(tool),
                    "scope": call_scope(tool, approved),
                    "permission": "allow",
                },
            )
        )
        db.commit()
        assert permission(db, run, tool, approved) == "allow"
        assert permission(db, run, tool, {"command": "rm -rf /workspace"}) == "ask"


def test_permission_rule_api_persists_real_scope_and_legacy_empty_scope_matches(signed):
    run_id, tool = make_run(tool_name="run_terminal", mode="chat")
    with SessionLocal() as db:
        run = db.get(Run, run_id)
        response = signed.post(
            "/api/v1/permission-rules",
            json={"tool_id": tool["id"], "permission": "deny"},
        )
        assert response.status_code == 200
        assert response.json()["data"]["scope"] == {"workspace": "/workspace"}
        assert permission(db, run, tool, {"command": "echo hi"}) == "deny"
        legacy = next(r for r in db.scalars(select(Permission)) if r.data.get("tool_id") == tool["id"])
        legacy.data = {**legacy.data, "scope": {}}
        db.commit()
        assert permission(db, run, tool, {"command": "echo hi"}) == "deny"


def test_security_headers_include_request_id_and_permissions_policy(signed):
    response = signed.get("/api/v1/auth/me", headers={"X-Request-ID": "test-request-id"})
    assert response.headers["X-Request-ID"] == "test-request-id"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert "camera=()" in response.headers["Permissions-Policy"]
    assert response.headers["Cross-Origin-Resource-Policy"] == "same-origin"


def test_audit_events_are_readable_and_filterable(signed):
    created = signed.post("/api/v1/conversation-folders", json={"name": "audit folder"})
    assert created.status_code == 200
    rows = signed.get("/api/v1/audit-events?action=conversation-folder.create").json()
    assert any(row["data"].get("target") == created.json()["id"] for row in rows)


def test_browser_setup_bundle_and_deferred_install_status(signed, monkeypatch):
    from mix_agent.api import routes_settings

    async def provisioner(kind, path, payload, timeout=120):
        assert kind == "browser-provisioner"
        if path == "/install":
            return {"status": "installing", "failure": None, "progress": 42, "stage": "ダウンロード中"}
        return {"status": "ready", "failure": None, "progress": 100, "stage": "利用可能"}

    monkeypatch.setattr(routes_settings, "runner_request", provisioner)
    response = signed.post("/api/v1/browser/enable")
    assert response.status_code == 200
    assert {"browser_open", "browser_read", "browser_click", "browser_type"} <= set(
        response.json()["tool_ids"]
    )
    response = signed.post("/api/v1/browser/install")
    assert response.status_code == 200
    assert response.json()["status"] == "installing"
    assert response.json()["progress"] == 42
    response = signed.get("/api/v1/browser/status")
    assert response.status_code == 200
    assert response.json()["progress"] == 100
    response = signed.get("/api/v1/settings")
    assert response.status_code == 200
    assert response.json()["data"]["browser_install_status"] == "ready"
    assert response.json()["data"]["browser_install_progress"] == 100
    with SessionLocal() as db:
        rules = list(db.scalars(select(Permission)))
        browser = [row.data for row in rules if row.data.get("tool_id", "").startswith("browser_")]
        assert browser and all(row["permission"] == "allow" for row in browser)


def test_settings_persist_dns_filter_to_the_policy(signed, tmp_path, monkeypatch):
    import json

    from mix_agent import config

    monkeypatch.setattr(config, "DATA", tmp_path)
    policy = tmp_path / "egress" / "policy.json"
    monkeypatch.setenv("MIX_DNS_POLICY_FILE", str(policy))
    assert signed.get("/api/v1/settings").json()["data"]["dns_filter"] == "off"
    response = signed.put("/api/v1/settings", json={"dns_filter": "cloudflare_family"})
    assert response.status_code == 200, response.text
    assert response.json()["data"]["dns_filter"] == "cloudflare_family"
    assert signed.get("/api/v1/settings").json()["data"]["dns_filter"] == "cloudflare_family"
    assert json.loads(policy.read_text()) == {
        "mode": "public_web",
        "allowed_domains": [],
        "dns": {"filter": "cloudflare_family"},
    }


def test_skill_revision_restore(signed):
    row = signed.post(
        "/api/v1/skills",
        json={"name": "release", "description": "verify", "content": "run tests"},
    )
    assert row.status_code == 200, row.text
    key = row.json()["id"]
    assert (
        signed.patch(
            "/api/v1/skills/" + key,
            json={
                "name": "release",
                "description": "verify",
                "content": "run tests then build",
                "enabled": True,
            },
        ).status_code
        == 200
    )
    revisions = signed.get("/api/v1/skills/" + key + "/revisions").json()
    assert revisions[0]["data"]["previous"]["content"] == "run tests"
    assert signed.delete("/api/v1/skills/" + key).status_code == 200
    assert signed.post("/api/v1/skills/" + key + "/restore/" + revisions[0]["id"]).status_code == 200
    assert signed.get("/api/v1/skills?q=release").json()[0]["data"]["content"] == "run tests"


def test_model_override_and_provider_secret(signed):
    response = signed.post(
        "/api/v1/providers",
        json={
            "name": "Local",
            "kind": "compatible",
            "base_url": "http://localhost:9999/v1",
            "allow_private": True,
            "api_key": "test-key-should-not-leak",
        },
    )
    assert response.status_code == 200, response.text
    provider = response.json()
    assert "test-key-should-not-leak" not in response.text
    assert provider["data"]["has_secret_id"]
    row = signed.post("/api/v1/models", json={"provider_id": provider["id"], "model_id": "model"}).json()
    assert signed.patch("/api/v1/models/" + row["id"], json={"overrides": {"tools": True}}).status_code == 200
    assert signed.get("/api/v1/models").json()[0]["data"]["overrides"]["tools"] is True


def test_message_requires_idempotency_key(signed):
    conversation = signed.post("/api/v1/conversations", json={}).json()
    response = signed.post(
        "/api/v1/conversations/" + conversation["id"] + "/messages",
        json={"model_id": "not-real", "content": "hello"},
    )
    assert response.status_code == 422


def test_memory_scope_is_a_soft_retrieval_signal(signed):
    from mix_agent.memory import service

    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        service.change(db, owner, "user preference", confidence=0.9)
        # §2's vocabulary: an unknown scope falls back to the row default, so
        # the second memory needs a real scope to be distinguishable at all.
        service.change(db, owner, "agent-only decision", scope="task", confidence=0.9)
        db.commit()
        # A scope is a *soft* signal: the other scope stays retrievable, it
        # only ranks lower.
        user_ranked = service.search(db, owner, scopes=["user"])
        task_ranked = service.search(db, owner, scopes=["task"])
        assert {row["content"] for row in user_ranked} == {"user preference", "agent-only decision"}
        assert user_ranked[0]["content"] == "user preference"
        assert task_ranked[0]["content"] == "agent-only decision"


def test_messages_page_returns_runs_from_the_same_newest_page(signed, monkeypatch):
    from mix_agent.api.helpers import pagination

    monkeypatch.setattr(pagination, "MESSAGE_PAGE_LIMIT", 2)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        conversation = Conversation(owner_id=owner, data={"title": "paged"})
        db.add(conversation)
        db.flush()
        base = datetime.now(UTC) - timedelta(minutes=10)
        message_ids, run_ids = [], []
        for index in range(4):
            message = Message(
                owner_id=owner,
                conversation_id=conversation.id,
                created_at=base + timedelta(minutes=index),
                data={"role": "user", "content": f"m{index}"},
            )
            db.add(message)
            db.flush()
            run = Run(
                owner_id=owner,
                conversation_id=conversation.id,
                request_key=uid(),
                status="completed",
                created_at=base + timedelta(minutes=index, seconds=1),
                data={"status": "completed", "input_message_id": message.id},
            )
            db.add(run)
            db.flush()
            message_ids.append(message.id)
            run_ids.append(run.id)
        db.commit()
        key = conversation.id

    history = signed.get(f"/api/v1/conversations/{key}/messages").json()
    # Both collections must be the newest page, paired with each other. The
    # old query read the oldest runs and left every message_id unmatched.
    assert [row["id"] for row in history["messages"]] == message_ids[2:]
    assert [row["id"] for row in history["runs"]] == run_ids[2:]
    assert [row["message_id"] for row in history["runs"]] == message_ids[2:]


def test_message_retry_and_saved_selection(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    body = {"model_id": model_id, "content": "hello", "mode": "chat"}
    headers = {"Idempotency-Key": "stable-retry-key"}
    first = signed.post(url, json=body, headers=headers)
    assert first.status_code == 200, first.text
    assert signed.post(url, json=body, headers=headers).json() == first.json()
    assert signed.post(url, json={**body, "content": "changed"}, headers=headers).status_code == 409
    history = signed.get(url).json()
    assert len(history["messages"]) == len(history["runs"]) == 1
    assert history["selection"]["model_id"] == model_id


def test_edit_message_truncates_later_turns_and_regenerates(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    headers = {"Idempotency-Key": "edit-turn-1"}
    first = signed.post(url, json={"model_id": model_id, "content": "first", "mode": "chat"}, headers=headers)
    assert first.status_code == 200, first.text
    with SessionLocal() as db:
        db.get(Run, first.json()["run_id"]).status = "completed"
        db.commit()
    second = signed.post(
        url,
        json={"model_id": model_id, "content": "second", "mode": "chat"},
        headers={"Idempotency-Key": "edit-turn-2"},
    )
    assert second.status_code == 200, second.text
    with SessionLocal() as db:
        db.get(Run, second.json()["run_id"]).status = "completed"
        db.commit()

    history = signed.get(url).json()
    target = history["messages"][0]["id"]
    edited = signed.post(
        "/api/v1/conversations/" + conversation["id"] + "/messages/" + target + "/edit",
        json={"model_id": model_id, "content": "first (edited)", "mode": "chat"},
        headers={"Idempotency-Key": "edit-turn-3"},
    )
    assert edited.status_code == 200, edited.text

    history = signed.get(url).json()
    # The edited turn replaces the old one, and the turn that followed it — which
    # answered the old wording — is gone along with its Run.
    assert [message["data"]["content"] for message in history["messages"]] == ["first (edited)"]
    assert len(history["runs"]) == 1
    assert history["messages"][0]["id"] != target
    assert edited.json()["run_id"] == history["runs"][0]["id"]


def test_edit_message_rejects_assistant_and_other_conversations(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    posted = signed.post(
        url,
        json={"model_id": model_id, "content": "hello", "mode": "chat"},
        headers={"Idempotency-Key": "edit-role-1"},
    )
    assert posted.status_code == 200, posted.text
    with SessionLocal() as db:
        own_run = db.get(Run, posted.json()["run_id"])
        own_run.status = "completed"
        assistant = Message(
            owner_id=own_run.owner_id,
            conversation_id=conversation["id"],
            data={"role": "assistant", "content": "reply"},
        )
        db.add(assistant)
        db.commit()
        assistant_id = assistant.id
    # An assistant turn is not editable.
    assert (
        signed.post(
            url + "/" + assistant_id + "/edit",
            json={"content": "x"},
            headers={"Idempotency-Key": "edit-role-2"},
        ).status_code
        == 422
    )
    # A user message from another conversation cannot be edited through it.
    target = signed.get(url).json()["messages"][0]["id"]
    other = signed.post("/api/v1/conversations", json={}).json()
    assert (
        signed.post(
            "/api/v1/conversations/" + other["id"] + "/messages/" + target + "/edit",
            json={"content": "x"},
            headers={"Idempotency-Key": "edit-role-3"},
        ).status_code
        == 422
    )


def test_edit_message_failure_keeps_the_history(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    posted = signed.post(
        url,
        json={"model_id": model_id, "content": "keep me", "mode": "chat"},
        headers={"Idempotency-Key": "edit-fail-1"},
    )
    assert posted.status_code == 200, posted.text
    with SessionLocal() as db:
        db.get(Run, posted.json()["run_id"]).status = "completed"
        db.commit()
    target = signed.get(url).json()["messages"][0]["id"]
    # A model that does not exist fails the send path. The truncation has to be
    # part of that same failed transaction, so the original turn survives
    # instead of the conversation being emptied with nothing to replace it.
    failed = signed.post(
        url + "/" + target + "/edit",
        json={"model_id": "missing-model", "content": "edited", "mode": "chat"},
        headers={"Idempotency-Key": "edit-fail-2"},
    )
    assert failed.status_code == 404, failed.text
    history = signed.get(url).json()
    assert [message["data"]["content"] for message in history["messages"]] == ["keep me"]
    assert len(history["runs"]) == 1


def test_edit_idempotency_is_scoped_to_the_target_message(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    for index, key in enumerate(("edit-scope-seed-1", "edit-scope-seed-2")):
        posted = signed.post(
            url,
            json={"model_id": model_id, "content": f"turn {index}", "mode": "chat"},
            headers={"Idempotency-Key": key},
        )
        assert posted.status_code == 200, posted.text
        with SessionLocal() as db:
            db.get(Run, posted.json()["run_id"]).status = "completed"
            db.commit()
    messages = signed.get(url).json()["messages"]
    target, later = messages[0]["id"], messages[1]["id"]
    body = {"model_id": model_id, "content": "turn 0 (edited)", "mode": "chat"}
    headers = {"Idempotency-Key": "edit-scope-key"}
    edited = signed.post(url + "/" + target + "/edit", json=body, headers=headers)
    assert edited.status_code == 200, edited.text
    # Retrying the same edit is idempotent...
    retried = signed.post(url + "/" + target + "/edit", json=body, headers=headers)
    assert retried.status_code == 200, retried.text
    assert retried.json() == edited.json()
    # ...but the same key against a *different* turn is a different request, not
    # a retry, so it must not be answered with the first Run.
    conflict = signed.post(url + "/" + later + "/edit", json=body, headers=headers)
    assert conflict.status_code == 409, conflict.text


def test_delete_message_tail_defers_artifact_unlink_until_commit(signed, tmp_path, monkeypatch):
    from datetime import UTC, datetime, timedelta

    from mix_agent import config
    from mix_agent.api import routes

    monkeypatch.setattr(config, "ARTIFACTS", tmp_path)
    base = datetime.now(UTC)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        conversation = Conversation(owner_id=owner, data={"title": "t", "state": "active"})
        artifact = Artifact(
            owner_id=owner,
            data={"name": "note.txt", "mime": "text/plain", "size": 3},
        )
        db.add_all([conversation, artifact])
        db.flush()
        (tmp_path / artifact.id).write_bytes(b"abc")
        kept = Message(
            owner_id=owner,
            conversation_id=conversation.id,
            data={"role": "user", "content": "keep"},
            created_at=base,
        )
        doomed = Message(
            owner_id=owner,
            conversation_id=conversation.id,
            data={"role": "user", "content": "drop", "artifact_ids": [artifact.id]},
            created_at=base + timedelta(seconds=1),
        )
        db.add_all([kept, doomed])
        db.flush()
        kept_id, doomed_id, artifact_id = kept.id, doomed.id, artifact.id
        # The rows have to exist before the rollback below: the test proves
        # that the *deletion* is transactional, so what survives it is the
        # committed conversation, not an uncommitted insert.
        db.commit()

        paths = routes._delete_message_tail(db, conversation, doomed_id)
        # Nothing is unlinked here: the replacement Run's transaction may still
        # roll back, so the bytes must outlive it. Only the caller unlinks after
        # the commit.
        assert (tmp_path / artifact_id).exists()
        assert any(str(path).endswith(artifact_id) for path in paths)
        db.rollback()

    with SessionLocal() as db:
        assert db.get(Message, kept_id) is not None
        assert db.get(Message, doomed_id) is not None
        assert db.get(Artifact, artifact_id) is not None
    assert (tmp_path / artifact_id).exists()


def test_message_uses_auto_then_conversation_selection_when_omitted(signed, monkeypatch):
    from mix_agent.api import routes_messages

    monkeypatch.setattr(routes_messages, "launch", lambda _: None)
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        provider = Provider(owner_id=owner, data={"kind": "compatible"})
        db.add(provider)
        db.flush()
        model = Model(owner_id=owner, data={"provider_id": provider.id, "model_id": "fake"})
        db.add(model)
        db.commit()
        model_id = model.id
    assert (
        signed.put(
            "/api/v1/settings",
            json={
                "default_model_id": "auto",
                "auto_model_ids": [model_id],
            },
        ).status_code
        == 200
    )
    conversation = signed.post("/api/v1/conversations", json={}).json()
    url = "/api/v1/conversations/" + conversation["id"] + "/messages"
    first = signed.post(url, json={"content": "hello"}, headers={"Idempotency-Key": "auto-first"})
    assert first.status_code == 200, first.text
    with SessionLocal() as db:
        db.get(Run, first.json()["run_id"]).status = "completed"
        db.commit()
    second = signed.post(url, json={"content": "again"}, headers={"Idempotency-Key": "auto-second"})
    assert second.status_code == 200, second.text
    history = signed.get(url).json()
    # The conversation remembers what the next turn should reuse. Compare the
    # fields under test rather than the whole dict: selection also carries
    # per-conversation options such as research_mode.
    assert {key: history["selection"][key] for key in ("model_id", "agent_id", "mode")} == {
        "model_id": "auto",
        "agent_id": "",
        "mode": "chat",
    }
    with SessionLocal() as db:
        assert db.get(Run, first.json()["run_id"]).data["snapshot"]["requested_model_id"] == "auto"
        assert db.get(Run, second.json()["run_id"]).data["snapshot"]["requested_model_id"] == "auto"


def test_messages_are_scoped_to_their_conversation(signed):
    # `messages.conversation_id` is a real FK, so a true orphan cannot exist;
    # the history endpoint must still scope rows by the requested conversation
    # and 404 an unknown key instead of returning another thread's turns.
    source = signed.post("/api/v1/conversations", json={}).json()
    other = signed.post("/api/v1/conversations", json={}).json()
    with SessionLocal() as db:
        owner = db.scalar(select(User.id))
        db.add(
            Message(
                owner_id=owner,
                conversation_id=source["id"],
                data={"role": "user", "content": "scoped-turn"},
            )
        )
        db.commit()
    history = signed.get("/api/v1/conversations/" + other["id"] + "/messages").json()
    assert all(message["data"].get("content") != "scoped-turn" for message in history["messages"])
    assert signed.get("/api/v1/conversations/does-not-exist/messages").status_code == 404
