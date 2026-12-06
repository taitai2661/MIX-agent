//! Permission gate: stored rules decide whether a Tool runs, prompts block the
//! Run until answered, and "Always Allow" survives into later calls.

use mixd_storage::{SecretStore, Storage};
use mixd_tools::approval::ApprovalOutcome;
use mixd_tools::execute::{
    PermissionContext, ToolExecutor, MAX_APPROVAL_TTL_SECS, MIN_APPROVAL_EXTENSION_SECS,
};
use mixd_tools::permission::{PermissionDecision, RuleScope};
use std::env;
use std::sync::Arc;
use uuid::Uuid;

/// A bare context, with no workspace and no pattern target — the call shape
/// used by every legacy test. Newer tests construct their own context.
fn ctx() -> PermissionContext<'static> {
    PermissionContext {
        workspace_id: None,
        pattern_target: None,
        pattern_targets: Vec::new(),
    }
}

async fn executor() -> (ToolExecutor, std::path::PathBuf) {
    let dir = env::temp_dir().join(format!("mixd-perm-test-{}", Uuid::new_v4()));
    let storage = Arc::new(Storage::open(&dir).await.expect("open"));
    // The permission gate never touches the Keychain, so an in-memory store is
    // enough and keeps the tests off the user's real keychain.
    let secrets = Arc::new(SecretStore::new());
    (ToolExecutor::new(storage, secrets), dir)
}

const TOOL: &str = "terminal";

/// `approvals` references both `runs` and `tool_calls`, so a prompt can only be
/// opened for a call that is already on the timeline — same as in the engine.
async fn seed_call(executor: &ToolExecutor, tool_call_id: &str) -> Uuid {
    let pool = executor.storage.pool();
    let conversation_id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?1, ?2, '{}')")
        .bind(&conversation_id)
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .execute(pool)
        .await
        .expect("seed conversation");

    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES (?1, ?2, '{}', ?3, 'running', ?4)",
    )
    .bind(run_id.to_string())
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(&conversation_id)
    .bind(tool_call_id)
    .execute(pool)
    .await
    .expect("seed run");
    executor
        .record_tool_call(
            run_id,
            tool_call_id,
            TOOL,
            serde_json::json!({}),
            "awaiting_approval",
            None,
            None,
        )
        .await
        .expect("seed tool call");
    run_id
}

/// Seed a run with an explicit start time and wall-clock budget so the
/// approval clamp can be exercised without waiting real minutes.
async fn seed_call_with_budget(
    executor: &ToolExecutor,
    tool_call_id: &str,
    started_at: chrono::DateTime<chrono::Utc>,
    wall_clock_minutes: u64,
) -> Uuid {
    let pool = executor.storage.pool();
    let conversation_id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?1, ?2, '{}')")
        .bind(&conversation_id)
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .execute(pool)
        .await
        .expect("seed conversation");
    let run_id = Uuid::new_v4();
    let data = serde_json::json!({
        "startedAt": started_at.to_rfc3339(),
        "budget": { "wallClockMinutes": wall_clock_minutes },
    });
    sqlx::query(
        "INSERT INTO runs (id, owner_id, data, conversation_id, status, request_key) \
         VALUES (?1, ?2, ?3, ?4, 'running', ?5)",
    )
    .bind(run_id.to_string())
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(data.to_string())
    .bind(&conversation_id)
    .bind(tool_call_id)
    .execute(pool)
    .await
    .expect("seed run");
    executor
        .record_tool_call(
            run_id,
            tool_call_id,
            TOOL,
            serde_json::json!({}),
            "awaiting_approval",
            None,
            None,
        )
        .await
        .expect("seed tool call");
    run_id
}

#[tokio::test]
async fn approval_wait_is_clamped_to_the_remaining_run_budget() {
    let (executor, _dir) = executor().await;
    // 88 of 90 minutes are gone; a 24 h TTL must shrink to the two minutes the
    // Run actually has left.
    let started = chrono::Utc::now() - chrono::Duration::minutes(88);
    let run_id = seed_call_with_budget(&executor, "call-clamped", started, 90).await;
    executor.set_approval_ttl_secs(24 * 60 * 60);
    let (_rx, deadline) = executor
        .request_approval(
            run_id,
            "call-clamped",
            TOOL,
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let remaining = (deadline - chrono::Utc::now()).num_seconds();
    assert!(
        (1..=121).contains(&remaining),
        "approval deadline must follow the run budget, got {remaining}s"
    );
}

#[tokio::test]
async fn an_exhausted_run_budget_auto_denies_the_prompt() {
    let (executor, _dir) = executor().await;
    let started = chrono::Utc::now() - chrono::Duration::minutes(95);
    let run_id = seed_call_with_budget(&executor, "call-over-budget", started, 90).await;
    let (rx, deadline) = executor
        .request_approval(
            run_id,
            "call-over-budget",
            TOOL,
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("prompt must still resolve rather than error");
    assert!(deadline <= chrono::Utc::now() + chrono::Duration::seconds(1));
    assert_eq!(
        rx.await.expect("outcome delivered"),
        ApprovalOutcome::Deny,
        "the engine's auto-deny path must receive a Deny when the budget is gone"
    );
    assert!(executor.list_pending().await.is_empty());
    assert_eq!(executor.open_waiters().await, 0);
}

#[tokio::test]
async fn falls_back_to_the_tool_default_when_no_rule_exists() {
    let (executor, _dir) = executor().await;
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask
    );
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Allow
    );
}

#[tokio::test]
async fn stored_rule_overrides_the_default() {
    let (executor, _dir) = executor().await;
    executor
        .remember_rule(
            TOOL,
            PermissionDecision::Deny,
            RuleScope::Global,
            None,
            None,
        )
        .await
        .expect("write rule");
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny,
        "a deny rule must win over the tool default"
    );
    assert_ne!(
        executor
            .resolve_permission("web_fetch", &ctx(), PermissionDecision::Ask)
            .await,
        PermissionDecision::Deny,
        "rules must not leak across tools"
    );
}

#[tokio::test]
async fn a_later_settings_edit_beats_an_older_always_allow() {
    let (executor, _dir) = executor().await;
    executor
        .remember_rule(
            TOOL,
            PermissionDecision::Allow,
            RuleScope::Global,
            None,
            None,
        )
        .await
        .expect("always allow");
    // The user then changes the same tool to `deny` in Settings, which writes a
    // `global` scoped row. Ranking `always` first made this a no-op, with no
    // way left to revoke the always-allow.
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    sqlx::query(
        "INSERT INTO permission_rules (id, owner_id, data) VALUES (?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
    )
    .bind(format!("global:{TOOL}"))
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(
        serde_json::json!({
            "toolId": TOOL,
            "scope": "global",
            "decision": "deny",
            "updatedAt": chrono::Utc::now().to_rfc3339(),
        })
        .to_string(),
    )
    .execute(executor.storage.pool())
    .await
    .expect("settings rule");
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Ask)
            .await,
        PermissionDecision::Deny,
        "the newer Settings rule must win over the older always-allow"
    );
}

#[tokio::test]
async fn pending_prompt_blocks_until_answered() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-1").await;
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-1",
            TOOL,
            serde_json::json!({"cmd": "ls"}),
            None,
            None,
        )
        .await
        .expect("prompt");

    let pending = executor.list_pending().await;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].tool_name, TOOL);
    let approval_id = pending[0].approval_id.clone();

    // Resolving with "Always Allow" must both wake the Run and persist a rule
    // keyed on the Tool — not on the approval id.
    executor
        .resolve_approval(
            &approval_id,
            TOOL,
            ApprovalOutcome::Approve {
                remember: true,
                remember_session: false,
            },
        )
        .await
        .expect("resolve");

    assert_eq!(
        rx.await.expect("outcome delivered"),
        ApprovalOutcome::Approve {
            remember: true,
            remember_session: false,
        }
    );
    assert!(executor.list_pending().await.is_empty(), "prompt cleared");
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "Always Allow must apply to later calls without prompting"
    );
}

/// "Always Allow" must remember the *call* it was shown for, not the whole
/// tool. A prompt opened for one workspace and one command must not silently
/// permit a different target or a different workspace.
#[tokio::test]
async fn always_allow_is_scoped_to_the_prompted_call() {
    let (executor, _dir) = executor().await;
    let workspace = Uuid::new_v4();
    let run_id = seed_call(&executor, "call-scoped").await;
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-scoped",
            TOOL,
            serde_json::json!({"command": "ls -la"}),
            Some(workspace),
            Some("ls -la".to_string()),
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    executor
        .resolve_approval(
            &approval_id,
            TOOL,
            ApprovalOutcome::Approve {
                remember: true,
                remember_session: false,
            },
        )
        .await
        .expect("resolve");
    rx.await.expect("outcome delivered");

    let same_call = PermissionContext {
        workspace_id: Some(workspace),
        pattern_target: Some("ls -la"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &same_call, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "the prompted call must be remembered"
    );

    let other_command = PermissionContext {
        workspace_id: Some(workspace),
        pattern_target: Some("rm -rf /"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &other_command, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "a different command must still prompt"
    );

    let other_workspace = PermissionContext {
        workspace_id: Some(Uuid::new_v4()),
        pattern_target: Some("ls -la"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &other_workspace, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "another workspace must not inherit the allow"
    );
}

#[tokio::test]
async fn deny_wakes_the_run_without_creating_a_rule() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-2").await;
    let (rx, _expires) = executor
        .request_approval(run_id, "call-2", TOOL, serde_json::json!({}), None, None)
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();

    executor
        .resolve_approval(&approval_id, TOOL, ApprovalOutcome::Deny)
        .await
        .expect("resolve");

    assert_eq!(rx.await.expect("outcome delivered"), ApprovalOutcome::Deny);
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Allow,
        "a one-off denial must not change the standing rule"
    );
}

#[tokio::test]
async fn expired_prompts_are_not_listed() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-3").await;
    executor
        .request_approval(run_id, "call-3", TOOL, serde_json::json!({}), None, None)
        .await
        .expect("prompt");
    // Force the prompt to look stale.
    executor.pending.lock().await[0].expires_at = chrono::Utc::now() - chrono::Duration::seconds(1);
    assert!(executor.list_pending().await.is_empty());
}

/// An expired prompt used to survive in two places at once: the engine's
/// `select!` timeout branch only stops *waiting* (it never calls
/// `resolve_approval`), so the `waiters` channel stayed in the map and the
/// `approvals` row stayed `pending` forever.
#[tokio::test]
async fn an_expired_prompt_is_reclaimed_from_the_map_and_the_database() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-expired").await;
    let (_rx, _expires) = executor
        .request_approval(
            run_id,
            "call-expired",
            TOOL,
            serde_json::json!({"cmd": "rm -rf"}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    assert_eq!(executor.open_waiters().await, 1);

    // Simulate the TTL elapsing without anyone answering.
    executor.pending.lock().await[0].expires_at = chrono::Utc::now() - chrono::Duration::seconds(1);

    assert!(
        executor.list_pending().await.is_empty(),
        "an expired prompt must not be offered to the UI"
    );
    assert_eq!(
        executor.open_waiters().await,
        0,
        "the wake-up channel must be dropped with the prompt"
    );

    let status: String = sqlx::query_scalar("SELECT status FROM approvals WHERE id = ?")
        .bind(&approval_id)
        .fetch_one(executor.storage.pool())
        .await
        .expect("approval row");
    assert_eq!(status, "expired", "the row must not stay pending");

    let remaining: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM approvals WHERE status = 'pending'")
            .fetch_one(executor.storage.pool())
            .await
            .expect("count");
    assert_eq!(remaining, 0, "no pending approvals may outlive their TTL");

    // Sweeping twice must be harmless: the row is already closed and the
    // prompt is gone from memory.
    executor.sweep_expired().await;
    assert!(executor.list_pending().await.is_empty());
    assert_eq!(executor.open_waiters().await, 0);
}

/// Extending a prompt must move the in-memory deadline, the parked waiter and
/// the persisted row together; otherwise the reaper would close a card the UI
/// still shows as answerable.
#[tokio::test]
async fn extending_an_approval_moves_every_deadline() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-extended").await;
    let (_rx, before) = executor
        .request_approval(
            run_id,
            "call-extended",
            TOOL,
            serde_json::json!({"cmd": "npm test"}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();

    let (_run, _call, after) = executor
        .extend_approval(&approval_id, 300)
        .await
        .expect("extend");

    assert!(after > before, "the new deadline must move forward");
    assert_eq!(
        executor.list_pending().await[0].expires_at,
        after,
        "the in-memory prompt must expose the new deadline"
    );
    let persisted: String = sqlx::query_scalar("SELECT expires FROM approvals WHERE id = ?")
        .bind(&approval_id)
        .fetch_one(executor.storage.pool())
        .await
        .expect("approval row");
    assert_eq!(
        chrono::DateTime::parse_from_rfc3339(&persisted)
            .expect("rfc3339")
            .with_timezone(&chrono::Utc),
        after,
        "the approvals row must carry the same deadline"
    );

    // The prompt is still answerable after the extension.
    executor
        .resolve_approval(&approval_id, TOOL, ApprovalOutcome::Deny)
        .await
        .expect("resolve after extend");
    assert!(executor.list_pending().await.is_empty());
}

#[tokio::test]
async fn extension_rejects_out_of_range_seconds_and_honours_the_absolute_cap() {
    let (executor, _dir) = executor().await;
    executor.set_approval_ttl_secs(MAX_APPROVAL_TTL_SECS);
    let run_id = seed_call(&executor, "call-extension-bounds").await;
    let (_rx, before) = executor
        .request_approval(
            run_id,
            "call-extension-bounds",
            TOOL,
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();

    assert!(executor
        .extend_approval(&approval_id, MIN_APPROVAL_EXTENSION_SECS - 1)
        .await
        .is_err());
    assert!(executor
        .extend_approval(&approval_id, 24 * 60 * 60 + 1)
        .await
        .is_err());

    // The prompt is already at the 7-day ceiling, so another day is clamped.
    let (_, _, after) = executor
        .extend_approval(&approval_id, 24 * 60 * 60)
        .await
        .expect("extend");
    let cap = chrono::Utc::now() + chrono::Duration::seconds(MAX_APPROVAL_TTL_SECS);
    assert!(
        after >= before,
        "extension must never move a deadline backwards"
    );
    assert!(
        after <= cap + chrono::Duration::seconds(1),
        "cumulative deadline must stay under the absolute TTL cap"
    );
}

#[tokio::test]
async fn extending_a_resolved_prompt_is_rejected() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-gone").await;
    let (_rx, _expires) = executor
        .request_approval(run_id, "call-gone", TOOL, serde_json::json!({}), None, None)
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    executor
        .resolve_approval(&approval_id, TOOL, ApprovalOutcome::Deny)
        .await
        .expect("resolve");
    assert!(
        executor.extend_approval(&approval_id, 300).await.is_err(),
        "a resolved prompt must not be resurrected"
    );
}

/// Answering normally must clear all three copies too, so the sweep cannot be
/// the only path that keeps the structures in step.
#[tokio::test]
async fn resolving_a_prompt_clears_the_waiter_and_the_row() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-resolved").await;
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-resolved",
            TOOL,
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    assert_eq!(executor.open_waiters().await, 1);

    executor
        .resolve_approval(&approval_id, TOOL, ApprovalOutcome::Deny)
        .await
        .expect("resolve");
    rx.await.expect("outcome delivered");

    assert!(executor.list_pending().await.is_empty());
    assert_eq!(executor.open_waiters().await, 0);
    let status: String = sqlx::query_scalar("SELECT status FROM approvals WHERE id = ?")
        .bind(&approval_id)
        .fetch_one(executor.storage.pool())
        .await
        .expect("approval row");
    assert_eq!(status, "denied");
}

#[tokio::test]
async fn tool_name_is_recoverable_after_the_prompt_is_gone() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-4").await;
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-4",
            "browser_action",
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    drop(rx);
    executor.pending.lock().await.clear();

    assert_eq!(
        executor
            .tool_name_for_approval(&approval_id)
            .await
            .as_deref(),
        Some("browser_action"),
        "must fall back to the persisted approvals row"
    );
}

/// Helpers that insert a single rule row directly, bypassing `remember_rule`,
/// so we can pin every field (scope, pattern, decision, workspace id) the
/// tests want to verify.
async fn write_rule(
    executor: &ToolExecutor,
    id: &str,
    tool_id: &str,
    scope: &str,
    decision: &str,
    pattern: Option<&str>,
    workspace_id: Option<&str>,
) {
    let mut data = serde_json::json!({
        "toolId": tool_id,
        "scope": scope,
        "decision": decision,
        "pattern": pattern,
        "updatedAt": chrono::Utc::now().to_rfc3339(),
    });
    if let Some(ws) = workspace_id {
        data["workspaceId"] = serde_json::Value::String(ws.to_string());
    }
    sqlx::query(
        "INSERT INTO permission_rules (id, owner_id, data) VALUES (?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
    )
    .bind(id)
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(data.to_string())
    .execute(executor.storage.pool())
    .await
    .expect("write rule");
}

#[tokio::test]
async fn a_pattern_rule_only_matches_when_the_tool_target_fits() {
    let (executor, _dir) = executor().await;
    write_rule(
        &executor,
        "global:files:secret",
        "files",
        "global",
        "allow",
        Some("**/*.secret"),
        None,
    )
    .await;

    let allow_ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some("keys/api.secret"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &allow_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "a glob pattern must match its target"
    );

    let miss_ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &miss_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "a pattern rule must not widen access to other paths"
    );

    let no_target_ctx = PermissionContext {
        workspace_id: None,
        pattern_target: None,
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &no_target_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "a pattern rule with no target exposed by the tool falls back to default"
    );
}

#[tokio::test]
async fn a_workspace_deny_beats_a_global_allow() {
    let (executor, _dir) = executor().await;
    let workspace = Uuid::new_v4();

    write_rule(
        &executor,
        "global:files",
        "files",
        "global",
        "allow",
        None,
        None,
    )
    .await;
    write_rule(
        &executor,
        &format!("workspace:files:{workspace}"),
        "files",
        "workspace",
        "deny",
        None,
        Some(&workspace.to_string()),
    )
    .await;

    let ctx = PermissionContext {
        workspace_id: Some(workspace),
        pattern_target: None,
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Deny,
        "the workspace deny must win over the global allow"
    );

    let other_workspace_ctx = PermissionContext {
        workspace_id: Some(Uuid::new_v4()),
        pattern_target: None,
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &other_workspace_ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "an unrelated workspace still falls back to the global allow"
    );
}

#[tokio::test]
async fn workspace_rules_do_not_apply_to_calls_without_a_workspace() {
    let (executor, _dir) = executor().await;
    let workspace = Uuid::new_v4();
    write_rule(
        &executor,
        &format!("workspace:files:{workspace}"),
        "files",
        "workspace",
        "deny",
        None,
        Some(&workspace.to_string()),
    )
    .await;
    // A chat that isn't bound to any workspace must not be denied by a
    // workspace-scoped row, even if the workspace happens to exist.
    assert_eq!(
        executor
            .resolve_permission(
                "files",
                &PermissionContext {
                    workspace_id: None,
                    pattern_target: None,
                    pattern_targets: Vec::new(),
                },
                PermissionDecision::Allow,
            )
            .await,
        PermissionDecision::Allow
    );
}

/// "Allow for this session" must allow later calls without writing a durable
/// rule: closing the app has to forget it.
#[tokio::test]
async fn a_session_allow_is_not_persisted() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-session").await;
    let workspace = Uuid::new_v4();
    let scoped = PermissionContext {
        workspace_id: Some(workspace),
        pattern_target: None,
        pattern_targets: Vec::new(),
    };
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-session",
            TOOL,
            serde_json::json!({"cmd": "ls"}),
            Some(workspace),
            None,
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();

    executor
        .resolve_approval(
            &approval_id,
            TOOL,
            ApprovalOutcome::Approve {
                remember: false,
                remember_session: true,
            },
        )
        .await
        .expect("resolve");
    assert!(rx.await.is_ok());

    assert_eq!(
        executor
            .resolve_permission(TOOL, &scoped, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "the session grant must apply to later calls"
    );
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM permission_rules")
        .fetch_one(executor.storage.pool())
        .await
        .expect("count");
    assert_eq!(rows, 0, "a session grant must not reach the database");

    // A different workspace is unaffected.
    let other = PermissionContext {
        workspace_id: Some(Uuid::new_v4()),
        pattern_target: None,
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &other, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask
    );
}

/// The app refuses "Always Allow" for dangerous commands, but the tools layer
/// must enforce it too: a non-GUI caller can send `remember: true` directly.
#[tokio::test]
async fn a_dangerous_command_cannot_be_persisted_by_always_allow() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-dangerous-remember").await;
    let danger = "rm -rf ~";
    let (rx, _expires) = executor
        .request_approval(
            run_id,
            "call-dangerous-remember",
            TOOL,
            serde_json::json!({ "command": danger }),
            None,
            Some(danger.to_string()),
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();

    executor
        .resolve_approval(
            &approval_id,
            TOOL,
            ApprovalOutcome::Approve {
                remember: true,
                remember_session: true,
            },
        )
        .await
        .expect("resolve");

    // The Run still gets the one-off grant, but both remember flags are gone.
    assert_eq!(
        rx.await.expect("outcome delivered"),
        ApprovalOutcome::Approve {
            remember: false,
            remember_session: false,
        }
    );
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM permission_rules")
        .fetch_one(executor.storage.pool())
        .await
        .expect("count");
    assert_eq!(rows, 0, "no durable or session rule may be written");
    let ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some(danger),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "the dangerous command must prompt again next time"
    );

    // A safe command on another tool keeps the original behaviour.
    let run_id = seed_call(&executor, "call-safe-remember").await;
    executor
        .request_approval(
            run_id,
            "call-safe-remember",
            "files",
            serde_json::json!({ "path": "README.md" }),
            None,
            Some("README.md".to_string()),
        )
        .await
        .expect("prompt");
    let id = executor.list_pending().await[0].approval_id.clone();
    executor
        .resolve_approval(
            &id,
            "files",
            ApprovalOutcome::Approve {
                remember: true,
                remember_session: false,
            },
        )
        .await
        .expect("resolve");
    assert_eq!(
        executor
            .resolve_permission(
                "files",
                &PermissionContext {
                    workspace_id: None,
                    pattern_target: Some("README.md"),
                    pattern_targets: Vec::new(),
                },
                PermissionDecision::Ask,
            )
            .await,
        PermissionDecision::Allow
    );
}

#[tokio::test]
async fn an_unparseable_deny_pattern_fails_closed() {
    let (executor, _dir) = executor().await;
    // `***` is rejected by glob (only `*` and `**` are legal).
    write_rule(
        &executor,
        "global:files:broken-deny",
        "files",
        "global",
        "deny",
        Some("***"),
        None,
    )
    .await;
    let ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny,
        "a broken Deny glob must not silently become an allow"
    );

    write_rule(
        &executor,
        "global:git:broken-allow",
        "git",
        "global",
        "allow",
        Some("***"),
        None,
    )
    .await;
    assert_eq!(
        executor
            .resolve_permission("git", &ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "a broken Allow glob must not widen access"
    );
}

#[tokio::test]
async fn windows_style_globs_match_after_separator_normalisation() {
    let (executor, _dir) = executor().await;
    write_rule(
        &executor,
        "global:files:win-system",
        "files",
        "global",
        "deny",
        Some(r"C:\Windows\**\*"),
        None,
    )
    .await;
    let ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some(r"C:\Windows\System32\drivers\etc\hosts"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny,
        "a Windows recursive glob must be parsed, not substring-matched"
    );
}

#[tokio::test]
async fn headless_approval_reports_the_configured_ttl() {
    let (executor, _dir) = executor().await;
    executor.set_approval_ttl_secs(900);
    executor.set_headless_approval(Some(false));
    let (_rx, expires) = executor
        .request_approval(
            Uuid::new_v4(),
            "call-headless-ttl",
            TOOL,
            serde_json::json!({}),
            None,
            None,
        )
        .await
        .expect("headless prompt");
    let remaining = expires - chrono::Utc::now();
    assert!(
        remaining <= chrono::Duration::seconds(900) && remaining > chrono::Duration::seconds(895),
        "expected ~900 s from the configured TTL, got {remaining:?}"
    );
}

#[tokio::test]
async fn policy_file_fills_the_default_but_never_beats_a_stored_rule() {
    let (executor, _dir) = executor().await;
    let file = mixd_storage::policy::parse_policy_toml(
        "version = 1\n[[rules]]\ntool = \"files\"\ndecision = \"deny\"\npattern = \"**/.env\"\n",
    )
    .expect("policy file");
    executor.set_policy_file(Some(Arc::new(file)));

    let ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some("a/.env"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny,
        "the file policy supplies the decision when no DB rule matches"
    );
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Deny)
            .await,
        PermissionDecision::Deny
    );

    // A stored rule always wins over the file.
    executor
        .remember_rule(
            "files",
            PermissionDecision::Allow,
            RuleScope::Global,
            None,
            Some("**/.env"),
        )
        .await
        .expect("stored rule");
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow
    );

    // A file may never allow a dangerous terminal command.
    let allow_all =
        mixd_storage::policy::parse_policy_toml("version = 1\n[defaults]\ndecision = \"allow\"\n")
            .expect("allow-all policy");
    executor.set_policy_file(Some(Arc::new(allow_all)));
    let danger = PermissionContext {
        workspace_id: None,
        pattern_target: Some("rm -rf ~"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission(TOOL, &danger, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask
    );
}

#[tokio::test]
async fn a_stored_allow_cannot_re_enable_a_tool_denied_path() {
    let (executor, _dir) = executor().await;
    executor
        .remember_rule(
            "files",
            PermissionDecision::Allow,
            RuleScope::Global,
            None,
            None,
        )
        .await
        .expect("stored rule");
    let ctx = PermissionContext {
        workspace_id: None,
        pattern_target: Some("a/.env"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("files", &ctx, PermissionDecision::Deny)
            .await,
        PermissionDecision::Deny,
        "a tool-level Deny is a hard floor regardless of call path"
    );
}

#[tokio::test]
async fn a_broken_policy_file_asks_even_for_permissive_tools() {
    let (executor, _dir) = executor().await;
    // A file that exists but failed to load is an explicit fail-closed ask.
    // The schema fallback (`default_decision_explicit = false`) alone would
    // fall through to the tool's Allow default here.
    executor.set_policy_file(Some(Arc::new(
        mixd_storage::policy::PolicyFile::fail_closed(),
    )));
    assert_eq!(
        executor
            .resolve_permission("files", &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Ask
    );
}

#[tokio::test]
async fn a_policy_file_without_an_explicit_default_uses_the_tool_decision() {
    let (executor, _dir) = executor().await;
    // A file that only declares one unrelated rule must not turn every other
    // tool into `Ask` just because the parser's schema default is `ask`.
    let file = mixd_storage::policy::parse_policy_toml(
        "version = 1\n[[rules]]\ntool = \"terminal\"\ndecision = \"ask\"\n",
    )
    .expect("policy file");
    executor.set_policy_file(Some(Arc::new(file)));

    assert_eq!(
        executor
            .resolve_permission("files", &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Allow
    );
    assert_eq!(
        executor
            .resolve_permission("files", &ctx(), PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask
    );

    // An explicit `[defaults] decision` is a real policy choice and still wins.
    let explicit =
        mixd_storage::policy::parse_policy_toml("version = 1\n[defaults]\ndecision = \"deny\"\n")
            .expect("explicit policy default");
    executor.set_policy_file(Some(Arc::new(explicit)));
    assert_eq!(
        executor
            .resolve_permission("files", &ctx(), PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny
    );
}

#[tokio::test]
async fn an_allow_rule_does_not_cover_unapproved_batch_targets() {
    let (executor, _dir) = executor().await;
    executor
        .remember_rule(
            "edit",
            PermissionDecision::Allow,
            RuleScope::Global,
            None,
            Some("src/*.rs"),
        )
        .await
        .expect("stored rule");

    let batch = PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: vec!["README.md".to_string()],
    };
    assert_eq!(
        executor
            .resolve_permission("edit", &batch, PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "allowing src/main.rs must not approve another file in the batch"
    );

    let single = PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: Vec::new(),
    };
    assert_eq!(
        executor
            .resolve_permission("edit", &single, PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow
    );
}

#[tokio::test]
async fn always_allow_on_a_batch_remembers_every_target() {
    let (executor, _dir) = executor().await;
    let run_id = seed_call(&executor, "call-batch").await;
    let (rx, _expires) = executor
        .request_approval_graded(
            run_id,
            "call-batch",
            "edit",
            serde_json::json!({"edits": []}),
            None,
            Some("src/main.rs".to_string()),
            vec!["src/lib.rs".to_string()],
            mixd_tools::risk::RiskAssessment::safe(),
        )
        .await
        .expect("prompt");
    let approval_id = executor.list_pending().await[0].approval_id.clone();
    executor
        .resolve_approval(
            &approval_id,
            "edit",
            ApprovalOutcome::Approve {
                remember: true,
                remember_session: false,
            },
        )
        .await
        .expect("resolve");
    rx.await.expect("outcome delivered");

    let batch = |second: &str| PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: vec![second.to_string()],
    };
    assert_eq!(
        executor
            .resolve_permission("edit", &batch("src/lib.rs"), PermissionDecision::Ask)
            .await,
        PermissionDecision::Allow,
        "the remembered digest covers the whole approved batch"
    );
    assert_eq!(
        executor
            .resolve_permission("edit", &batch("README.md"), PermissionDecision::Ask)
            .await,
        PermissionDecision::Ask,
        "a different second file must not be covered by the remembered batch"
    );
}

#[tokio::test]
async fn pattern_rules_match_every_target_of_a_batch() {
    let (executor, _dir) = executor().await;
    let file = mixd_storage::policy::parse_policy_toml(
        "version = 1\n[[rules]]\ntool = \"edit\"\ndecision = \"deny\"\npattern = \"**/.env\"\n",
    )
    .expect("policy file");
    executor.set_policy_file(Some(Arc::new(file)));

    // The denied file is not the first target: a rule must still see it.
    let batch = PermissionContext {
        workspace_id: None,
        pattern_target: Some("src/main.rs"),
        pattern_targets: vec![".env".to_string()],
    };
    assert_eq!(
        executor
            .resolve_permission("edit", &batch, PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny,
        "a deny rule must cover every file touched by a batch edit"
    );

    // The same applies to stored rules.
    executor.set_policy_file(None);
    executor
        .remember_rule(
            "edit",
            PermissionDecision::Deny,
            RuleScope::Global,
            None,
            Some("**/.env"),
        )
        .await
        .expect("stored rule");
    assert_eq!(
        executor
            .resolve_permission("edit", &batch, PermissionDecision::Allow)
            .await,
        PermissionDecision::Deny
    );
}
