//! Checkpoint state round trips.
//!
//! A checkpoint used to keep only the transcript and two counters, so a resume
//! rebuilt the verification ledger, plan, summary and generation settings from
//! scratch. These tests cover the companion state record on both sides of the
//! JSON boundary: a full round trip with non-default values and a legacy row
//! that predates the record.

use std::sync::Arc;

use mixd_core::mode::Mode;
use mixd_core::routing::{StepTier, TierModel};
use mixd_core::runs::checkpoint_store::CheckpointStore;
use mixd_core::runs::engine::{
    apply_checkpoint_state_to_request, AutoFallback, CheckpointSnapshot, CheckpointState,
    FileSnapshot, GenerationCheckpoint, HistoryMessage, RunEngine, RunRequest, TierCheckpoint,
    TierModelCheckpoint,
};
use mixd_core::runs::state::RunStatus;
use mixd_providers::ReasoningControl;
use mixd_storage::SecretStore;
use uuid::Uuid;

struct Harness {
    storage: Arc<mixd_storage::Storage>,
    conversation_id: Uuid,
    run_id: Uuid,
}

impl Harness {
    async fn new() -> Self {
        let unique = format!(
            "mixd-checkpoint-state-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        );
        let data_dir = std::env::temp_dir().join(unique);
        let storage = Arc::new(
            mixd_storage::Storage::open(&data_dir)
                .await
                .expect("open storage"),
        );
        let conversation_id = Uuid::new_v4();
        sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?, ?, ?)")
            .bind(conversation_id.to_string())
            .bind(mixd_storage::records::SINGLE_USER_ID)
            .bind("{}")
            .execute(storage.pool())
            .await
            .expect("insert conversation");
        let run_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO runs (id, owner_id, conversation_id, request_key, data, status) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(run_id.to_string())
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(conversation_id.to_string())
        .bind(Uuid::new_v4().to_string())
        .bind("{\"status\":\"interrupted\"}")
        .bind("interrupted")
        .execute(storage.pool())
        .await
        .expect("insert run");
        Self {
            storage,
            conversation_id,
            run_id,
        }
    }
}

/// `ReasoningControl` lives in the providers crate and does not derive
/// `PartialEq`; compare the variant we care about instead.
fn is_high_reasoning(value: &Option<ReasoningControl>) -> bool {
    matches!(value, Some(ReasoningControl::High))
}

fn sample_state() -> CheckpointState {
    let mut state = CheckpointState {
        verification: mixd_core::runs::engine::VerificationCheckpoint {
            outstanding: [(
                "path:src/main.rs".to_string(),
                "destructive edit".to_string(),
            )]
            .into_iter()
            .collect(),
            confirmed: vec!["path:src/lib.rs".to_string()],
            root: Some("/workspace/app".to_string()),
            last_reason: Some("destructive edit".to_string()),
            verify_command: Some("cargo test".to_string()),
            unverified: vec!["src/main.rs".to_string()],
            verified_by: Some("engine".to_string()),
        },
        todos: vec![mixd_core::runs::engine::TodoCheckpoint {
            id: 3,
            content: "finish the resume path".to_string(),
            status: "in_progress".to_string(),
        }],
        stagnation: mixd_core::runs::engine::StagnationCheckpoint {
            window: vec!["mutation".to_string(), "tool_failure".to_string()],
            seen_reads: vec!["files:read:src/lib.rs".to_string()],
        },
        undo_snapshots: vec![FileSnapshot {
            path: std::path::PathBuf::from("/workspace/app/src/main.rs"),
            previous: Some(b"before".to_vec()),
        }],
        generation: GenerationCheckpoint {
            temperature: Some(0.42),
            reasoning: Some(ReasoningControl::High),
            max_tokens: Some(4096),
            keep_alive: Some("10m".to_string()),
        },
        auto_fallbacks: vec![AutoFallback {
            model_id: "p1:fallback".to_string(),
            provider_id: "p1".to_string(),
            context_window: 32_000,
            keep_alive: Some("5m".to_string()),
        }],
        tier: TierCheckpoint {
            step_models: vec![TierModelCheckpoint::new(&TierModel {
                tier: StepTier::Cheap,
                model_id: "p1:cheap".to_string(),
                provider_id: "p1".to_string(),
                context_window: 8_000,
                keep_alive: None,
                ..Default::default()
            })],
            monthly_pressure: 0.75,
            summary: mixd_core::context::TieredSummary {
                active: "edited the checkpoint store".to_string(),
                archive: vec!["older work".to_string()],
            },
            task_state: mixd_core::context::TaskState {
                goal: "restore every field".to_string(),
                plan: vec!["save".to_string(), "resume".to_string()],
                pending: vec!["verify".to_string()],
                important_facts: vec!["schema version 2".to_string()],
                artifacts: vec!["src/main.rs".to_string()],
                open_questions: vec!["why?".to_string()],
            },
            context_tiered_summary: Some(true),
            checkpoint_every_steps: Some(7),
        },
        ..Default::default()
    };
    state.counters.pending_provider_errors = 2;
    state.counters.unverified_repair_turns = 1;
    state.counters.auto_verified = true;
    state.counters.plan_approved = true;
    state.counters.summary_failures = 2;
    state
}

fn base_request(harness: &Harness) -> RunRequest {
    RunRequest {
        run_id: harness.run_id,
        conversation_id: harness.conversation_id,
        workspace_id: Uuid::new_v4(),
        root_path: None,
        additional_paths: Vec::new(),
        mode: Mode::Thinking,
        model_id: "p1:primary".to_string(),
        provider_id: "p1".to_string(),
        system: None,
        verify_command: None,
        format_command: None,
        context_window: 8_000,
        temperature: None,
        reasoning: None,
        max_tokens: None,
        keep_alive: None,
        temporary: false,
        tools: Arc::new(Vec::new()),
        history: Vec::new(),
        user_message: String::new(),
        resume_from: None,
        auto_fallbacks: Vec::new(),
        step_models: Vec::new(),
        monthly_pressure: 0.0,
    }
}

#[tokio::test]
async fn checkpoint_state_round_trips_with_non_default_values() {
    let harness = Harness::new().await;
    let store = CheckpointStore::new(4);
    let snapshot = CheckpointSnapshot {
        step_index: 12,
        tool_calls: 9,
        messages: vec![HistoryMessage {
            role: "user".to_string(),
            content: "keep going".to_string(),
            tool_call_id: None,
            name: None,
            tool_calls: Vec::new(),
            is_error: false,
            native: Vec::new(),
        }],
    };
    let state = sample_state();
    let id = store
        .save_with_state(
            harness.run_id,
            12,
            9,
            &snapshot,
            &state,
            harness.storage.as_ref(),
        )
        .await
        .expect("save checkpoint");

    // The companion record is part of the same JSON row as the transcript.
    let raw: String = sqlx::query_scalar("SELECT data FROM run_checkpoints WHERE id = ?")
        .bind(&id)
        .fetch_one(harness.storage.pool())
        .await
        .expect("read checkpoint JSON");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("parse checkpoint JSON");
    assert!(json.get("state").is_some());

    let (loaded, loaded_state) = store
        .load_with_state(harness.run_id, &id, harness.storage.as_ref())
        .await
        .expect("load checkpoint");
    assert_eq!(loaded.step_index, 12);
    assert_eq!(loaded.tool_calls, 9);
    assert_eq!(loaded.messages.len(), 1);
    assert_eq!(
        loaded_state
            .verification
            .outstanding
            .get("path:src/main.rs")
            .unwrap(),
        "destructive edit"
    );
    assert_eq!(
        loaded_state.verification.verify_command.as_deref(),
        Some("cargo test")
    );
    assert_eq!(loaded_state.todos, state.todos);
    assert_eq!(loaded_state.stagnation.window, state.stagnation.window);
    assert_eq!(
        loaded_state.stagnation.seen_reads,
        state.stagnation.seen_reads
    );
    assert_eq!(loaded_state.undo_snapshots.len(), 1);
    assert_eq!(
        loaded_state.undo_snapshots[0].previous.as_deref(),
        Some(b"before".as_slice())
    );
    assert_eq!(loaded_state.generation.temperature, Some(0.42));
    assert!(is_high_reasoning(&loaded_state.generation.reasoning));
    assert_eq!(loaded_state.generation.max_tokens, Some(4096));
    assert_eq!(loaded_state.generation.keep_alive.as_deref(), Some("10m"));
    assert_eq!(loaded_state.auto_fallbacks, state.auto_fallbacks);
    assert_eq!(loaded_state.tier.monthly_pressure, 0.75);
    assert_eq!(loaded_state.tier.step_models.len(), 1);
    assert_eq!(loaded_state.tier.step_models[0].tier, "cheap");
    assert_eq!(
        loaded_state.tier.summary.active,
        "edited the checkpoint store"
    );
    assert_eq!(loaded_state.tier.task_state.goal, "restore every field");
    assert_eq!(loaded_state.tier.context_tiered_summary, Some(true));
    assert_eq!(loaded_state.tier.checkpoint_every_steps, Some(7));
    assert_eq!(loaded_state.counters.pending_provider_errors, 2);
    assert_eq!(loaded_state.counters.unverified_repair_turns, 1);
    assert!(loaded_state.counters.auto_verified);
    assert!(loaded_state.counters.plan_approved);
    assert_eq!(loaded_state.counters.summary_failures, 2);
}

#[tokio::test]
async fn resuming_restores_request_settings_and_engine_state() {
    let harness = Harness::new().await;
    let store = CheckpointStore::new(4);
    let snapshot = CheckpointSnapshot {
        step_index: 3,
        tool_calls: 1,
        messages: Vec::new(),
    };
    let state = sample_state();
    let id = store
        .save_with_state(
            harness.run_id,
            3,
            1,
            &snapshot,
            &state,
            harness.storage.as_ref(),
        )
        .await
        .expect("save checkpoint");
    let restored = store
        .load_state(harness.run_id, &id, harness.storage.as_ref())
        .await
        .expect("load state");

    // Same steps `resume_run` takes before it spawns the engine loop.
    let mut request = base_request(&harness);
    apply_checkpoint_state_to_request(&mut request, &restored);
    assert_eq!(request.temperature, Some(0.42));
    assert!(is_high_reasoning(&request.reasoning));
    assert_eq!(request.max_tokens, Some(4096));
    assert_eq!(request.keep_alive.as_deref(), Some("10m"));
    assert_eq!(request.auto_fallbacks.len(), 1);
    assert_eq!(request.auto_fallbacks[0].model_id, "p1:fallback");
    assert_eq!(request.step_models.len(), 1);
    assert_eq!(request.step_models[0].tier, StepTier::Cheap);
    assert_eq!(request.monthly_pressure, 0.75);

    let engine = RunEngine::with_storage(harness.storage.clone(), Arc::new(SecretStore::new()));
    engine
        .restore_checkpoint_state(harness.run_id, restored.clone())
        .await;
    let in_engine = engine
        .restored_checkpoint(harness.run_id)
        .await
        .expect("restored state is available to the run loop");
    assert_eq!(in_engine.todos.len(), 1);
    assert_eq!(in_engine.tier.task_state.goal, "restore every field");
    assert_eq!(in_engine.undo_snapshots.len(), 1);
    // The run's status is unchanged by the restore: this is still the same Run.
    let status: String = sqlx::query_scalar("SELECT status FROM runs WHERE id = ?")
        .bind(harness.run_id.to_string())
        .fetch_one(harness.storage.pool())
        .await
        .expect("read run status");
    assert_eq!(status, RunStatus::Interrupted.as_str());
}

#[tokio::test]
async fn legacy_checkpoint_json_without_state_still_loads() {
    let harness = Harness::new().await;
    let store = CheckpointStore::new(4);
    let id = Uuid::new_v4().to_string();
    // Exactly the JSON a pre-upgrade build wrote: no `state` key at all.
    let legacy = serde_json::json!({
        "history": [{ "role": "user", "content": "old transcript" }],
        "counters": { "step": 2, "toolCount": 1 },
        "trigger": "interval",
    });
    sqlx::query(
        "INSERT INTO run_checkpoints (id, owner_id, data, run_id, step, tool_count, trigger) \
         VALUES (?, ?, ?, ?, ?, ?, 'interval')",
    )
    .bind(&id)
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(legacy.to_string())
    .bind(harness.run_id.to_string())
    .bind(2i64)
    .bind(1i64)
    .execute(harness.storage.pool())
    .await
    .expect("insert legacy checkpoint");

    let (snapshot, state) = store
        .load_with_state(harness.run_id, &id, harness.storage.as_ref())
        .await
        .expect("legacy checkpoint must still load");
    assert_eq!(snapshot.step_index, 2);
    assert_eq!(snapshot.tool_calls, 1);
    assert_eq!(snapshot.messages[0].content, "old transcript");
    let default = CheckpointState::default();
    assert!(state.verification.outstanding.is_empty());
    assert!(state.todos.is_empty());
    assert!(state.stagnation.window.is_empty());
    assert!(state.undo_snapshots.is_empty());
    assert!(state.generation.temperature.is_none());
    assert!(state.auto_fallbacks.is_empty());
    assert!(state.tier.summary.active == default.tier.summary.active);
    assert_eq!(state.counters.summary_failures, 0);

    // A partially populated `state` from a newer-but-incomplete writer must
    // also degrade field by field rather than discarding the checkpoint.
    let partial = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO run_checkpoints (id, owner_id, data, run_id, step, tool_count, trigger) \
         VALUES (?, ?, ?, ?, ?, ?, 'interval')",
    )
    .bind(&partial)
    .bind(mixd_storage::records::SINGLE_USER_ID)
    .bind(
        serde_json::json!({
            "history": [],
            "state": { "generation": { "max_tokens": 99 } },
        })
        .to_string(),
    )
    .bind(harness.run_id.to_string())
    .bind(3i64)
    .bind(0i64)
    .execute(harness.storage.pool())
    .await
    .expect("insert partial checkpoint");
    let (_, partial_state) = store
        .load_with_state(harness.run_id, &partial, harness.storage.as_ref())
        .await
        .expect("partial checkpoint must still load");
    assert_eq!(partial_state.generation.max_tokens, Some(99));
    assert!(partial_state.tier.step_models.is_empty());
}
