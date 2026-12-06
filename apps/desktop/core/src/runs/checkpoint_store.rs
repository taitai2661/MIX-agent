//! Checkpoint storage: keeps the most recent N snapshots per Run so the user
//! can resume from an exact step instead of starting over.

use std::sync::Arc;

use mixd_storage::Storage;

use super::engine::{CheckpointSnapshot, CheckpointState, SnapshotLedger};

pub struct CheckpointStore {
    pub keep: usize,
    /// Shared with the engine's undo ledger. When present, a new checkpoint
    /// carries the files the run has changed so a resume can still revert them.
    snapshots: Option<Arc<tokio::sync::Mutex<SnapshotLedger>>>,
}

impl CheckpointStore {
    pub fn new(keep: usize) -> Self {
        Self {
            keep,
            snapshots: None,
        }
    }

    /// Build a store that also captures undo history from the engine's ledger.
    pub fn with_snapshots(keep: usize, snapshots: Arc<tokio::sync::Mutex<SnapshotLedger>>) -> Self {
        Self {
            keep,
            snapshots: Some(snapshots),
        }
    }

    /// Persist a snapshot and return its id, capturing the state this layer
    /// can see (goal / checklist and undo history).
    ///
    /// The insert is returned as a `Result`: a checkpoint for a run with no
    /// parent row is rejected by the foreign key, and the caller must not
    /// announce a checkpoint that was never written.
    pub async fn save(
        &self,
        run_id: uuid::Uuid,
        step: u32,
        tool_count: u32,
        snapshot: &CheckpointSnapshot,
        storage: &Storage,
    ) -> anyhow::Result<String> {
        // Capture the state this module can see: the goal / checklist rendered
        // earlier in the step and the run's undo ledger. Callers that own more
        // layers (verification, stagnation, generation settings) use
        // `save_with_state` to supply them explicitly.
        let mut state = super::engine::captured_checkpoint_state(run_id).await;
        if let Some(ledger) = &self.snapshots {
            state.undo_snapshots = ledger.lock().await.get(run_id).unwrap_or_default();
        }
        self.save_with_state(run_id, step, tool_count, snapshot, &state, storage)
            .await
    }

    /// Persist a snapshot together with the rest of the run's state.
    ///
    /// The companion record is stored under `"state"` next to the transcript;
    /// a reader that predates it simply sees a missing key and falls back to
    /// defaults.
    pub async fn save_with_state(
        &self,
        run_id: uuid::Uuid,
        step: u32,
        tool_count: u32,
        snapshot: &CheckpointSnapshot,
        state: &CheckpointState,
        storage: &Storage,
    ) -> anyhow::Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let data = serde_json::json!({
            "history": snapshot.messages,
            "counters": { "step": step, "toolCount": tool_count },
            "trigger": "interval",
            "state": state,
        });
        let insert = sqlx::query(
            "INSERT INTO run_checkpoints (id, owner_id, data, run_id, step, tool_count, trigger) \
             VALUES (?, ?, ?, ?, ?, ?, 'interval')",
        )
        .bind(&id)
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(data.to_string())
        .bind(run_id.to_string())
        .bind(step as i64)
        .bind(tool_count as i64)
        .execute(storage.pool())
        .await;
        insert.map_err(|err| {
            // The `run_checkpoints.run_id` foreign key makes this fail whenever
            // the parent run row is missing. Returning it lets the caller tell
            // the user the run has no resumable state instead of claiming a
            // checkpoint was saved.
            tracing::warn!(?err, %run_id, step, "checkpoint insert failed");
            anyhow::anyhow!("checkpoint insert failed for run {run_id} at step {step}: {err}")
        })?;

        // Trim old snapshots.
        mixd_storage::log_write(
            sqlx::query(
                "DELETE FROM run_checkpoints WHERE run_id = ? AND id NOT IN (\
                   SELECT id FROM run_checkpoints WHERE run_id = ? ORDER BY step DESC, created_at DESC LIMIT ?\
                 )",
            )
            .bind(run_id.to_string())
            .bind(run_id.to_string())
            .bind(self.keep as i64)
            .execute(storage.pool())
            .await,
            "trim run checkpoints",
        );

        Ok(id)
    }

    pub async fn load(
        &self,
        run_id: uuid::Uuid,
        checkpoint_id: &str,
        storage: &Storage,
    ) -> Option<CheckpointSnapshot> {
        self.load_with_state(run_id, checkpoint_id, storage)
            .await
            .map(|(snapshot, _)| snapshot)
    }

    /// Load both halves of a checkpoint. Missing or invalid companion state
    /// degrades to `CheckpointState::default()` so a checkpoint written before
    /// the field existed still resumes.
    pub async fn load_with_state(
        &self,
        run_id: uuid::Uuid,
        checkpoint_id: &str,
        storage: &Storage,
    ) -> Option<(CheckpointSnapshot, CheckpointState)> {
        let row: Option<(String, i64, i64)> = sqlx::query_as::<_, (String, i64, i64)>(
            "SELECT data, step, tool_count FROM run_checkpoints WHERE id = ? AND run_id = ?",
        )
        .bind(checkpoint_id)
        .bind(run_id.to_string())
        .fetch_optional(storage.pool())
        .await
        .unwrap_or(None);

        let (raw, step, tool_count) = row?;
        let data: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let history = data
            .get("history")
            .cloned()
            .unwrap_or(serde_json::json!([]));
        let messages: Vec<super::engine::HistoryMessage> =
            serde_json::from_value(history).unwrap_or_default();
        let state = data
            .get("state")
            .and_then(|value| serde_json::from_value::<CheckpointState>(value.clone()).ok())
            .unwrap_or_default();
        Some((
            CheckpointSnapshot {
                step_index: step as u32,
                tool_calls: tool_count as u32,
                messages,
            },
            state,
        ))
    }

    /// Read only the companion state of a checkpoint.
    pub async fn load_state(
        &self,
        run_id: uuid::Uuid,
        checkpoint_id: &str,
        storage: &Storage,
    ) -> Option<CheckpointState> {
        self.load_with_state(run_id, checkpoint_id, storage)
            .await
            .map(|(_, state)| state)
    }

    /// List checkpoint metadata for the UI, newest first.
    pub async fn list(&self, run_id: uuid::Uuid, storage: &Storage) -> Vec<(String, u32, String)> {
        sqlx::query_as::<_, (String, i64, String)>(
            "SELECT id, step, created_at FROM run_checkpoints WHERE run_id = ? \
             ORDER BY step DESC, created_at DESC",
        )
        .bind(run_id.to_string())
        .fetch_all(storage.pool())
        .await
        .map(|rows| {
            rows.into_iter()
                .map(|(id, step, created)| (id, step as u32, created))
                .collect()
        })
        .unwrap_or_default()
    }
}
