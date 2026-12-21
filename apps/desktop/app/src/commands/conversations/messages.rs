use super::*;

/// Row shape needed to decide whether an edit is a regeneration or a rewrite.
type EditTargetRow = (String, String, i64, Option<String>, Option<String>);

#[derive(Deserialize, Clone, Serialize)]
pub struct AttachmentInput {
    pub kind: String,
    pub mime_type: String,
    pub data_base64: String,
    pub filename: Option<String>,
}

#[derive(Deserialize)]
pub struct SendMessageInput {
    pub conversation_id: String,
    pub content: String,
    pub model_id: Option<String>,
    pub mode: Option<String>,
    pub workspace_id: Option<String>,
    pub attachments: Vec<AttachmentInput>,
    pub reasoning: Option<String>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    /// Docker-edition "temporary mode": no Memory retrieval, and the turn is
    /// purged once the Run ends.
    #[serde(default)]
    pub temporary_mode: bool,
    /// Only meaningful with `temporary_mode`: temporary runs expose no tools
    /// unless this is set, and even then Memory / Skill tools stay out.
    #[serde(default)]
    pub allow_tools: bool,
}

#[derive(Serialize)]
pub struct SendMessageOutput {
    pub run_id: String,
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, AppState>,
    input: SendMessageInput,
) -> Result<SendMessageOutput, String> {
    let conversation_id = input.conversation_id.clone();
    let output = dispatch_run(&state, input).await?;
    // Index the new user turn immediately; the Run's terminal event will
    // refresh the assistant preview/title when it finishes.
    state
        .spotlight
        .schedule(SpotlightKind::Conversation, &conversation_id)
        .await;
    Ok(output)
}

#[derive(Deserialize)]
pub struct EditMessageInput {
    pub conversation_id: String,
    pub message_id: String,
    pub content: String,
    pub model_id: Option<String>,
    pub mode: Option<String>,
    pub reasoning: Option<String>,
}

/// Edit a user turn and regenerate from it.
///
/// This is a "branch from here": the edited message and every message after it
/// are removed, together with the Runs their transcripts belonged to, and the
/// new text is dispatched as a fresh turn. Later turns are discarded rather
/// than kept because they answered the old wording — keeping them would leave
/// the conversation claiming the model replied to something the user never
/// sent.
#[tauri::command]
pub async fn edit_message(
    state: State<'_, AppState>,
    input: EditMessageInput,
) -> Result<SendMessageOutput, String> {
    let content = input.content.trim().to_string();
    if content.is_empty() {
        return Err("メッセージを入力してください".to_string());
    }
    let pool = state.storage.pool();

    // Locate the target by both id and conversation so a stray id from another
    // thread cannot be used to rewrite history. `created_at` + `rowid` is the
    // same ordering the transcript uses, so "onward" means what the UI shows.
    let target: Option<EditTargetRow> = sqlx::query_as(
        "SELECT json_extract(data, '$.role'), created_at, rowid, \
                json_extract(data, '$.attachments'), json_extract(data, '$.content') \
         FROM messages WHERE id = ? AND conversation_id = ?",
    )
    .bind(&input.message_id)
    .bind(&input.conversation_id)
    .fetch_optional(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    let Some((role, created_at, rowid, attachments_raw, original_content)) = target else {
        return Err("メッセージが見つかりません".to_string());
    };
    if role != "user" {
        return Err("ユーザーのメッセージのみ編集できます".to_string());
    }

    // Implicit feedback: re-sending the identical text is a regeneration,
    // changed text means the previous answer missed. Resolve the preceding
    // Auto answer *before* `dispatch` truncates the tail, and record it away
    // from `message_feedback` so explicit ratings keep their own row.
    let implicit_kind = if original_content.as_deref().map(str::trim) == Some(content.as_str()) {
        "regenerate"
    } else {
        "edit"
    };
    let prior_auto_answer: Option<String> = sqlx::query_scalar(
        "SELECT id FROM messages \
          WHERE conversation_id = ? \
            AND (created_at > ? OR (created_at = ? AND rowid > ?)) \
            AND json_extract(data, '$.role') = 'assistant' \
            AND json_extract(data, '$.autoSelection') IS NOT NULL \
          ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(&input.conversation_id)
    .bind(&created_at)
    .bind(&created_at)
    .bind(rowid)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    if let Some(answer_id) = prior_auto_answer {
        crate::commands::auto::record_implicit_feedback(pool, &answer_id, implicit_kind).await;
    }

    // Attachments are not editable in the transcript yet, but dropping them
    // because the text changed would silently turn an image question into a
    // text question, so the originals are carried into the replacement turn.
    // A stored attachment that no longer parses must not be dropped silently
    // either: refuse the edit rather than send the text without its image.
    let attachments: Vec<AttachmentInput> = match attachments_raw.as_deref() {
        None => Vec::new(),
        Some(raw) => serde_json::from_str(raw).map_err(|err| {
            tracing::warn!(
                %err,
                message_id = %input.message_id,
                "could not parse the edited message's attachments"
            );
            "元のメッセージの添付を読み込めませんでした".to_string()
        })?,
    };

    // The in-flight Run guard, the truncation and the replacement Run all live
    // in one transaction inside `dispatch`, so a Run cannot start against a
    // deleted tail and a failed dispatch cannot leave the transcript empty.
    let conversation_id = input.conversation_id.clone();
    let output = dispatch(
        &state,
        SendMessageInput {
            conversation_id: input.conversation_id,
            content,
            model_id: input.model_id,
            mode: input.mode,
            workspace_id: None,
            attachments,
            reasoning: input.reasoning,
            temperature: None,
            max_tokens: None,
            temporary_mode: false,
            allow_tools: false,
        },
        Some(TruncateTail { created_at, rowid }),
    )
    .await?;
    state
        .spotlight
        .schedule(SpotlightKind::Conversation, &conversation_id)
        .await;
    Ok(output)
}

#[derive(Deserialize)]
pub struct RollbackToMessageInput {
    pub conversation_id: String,
    pub message_id: String,
}

#[derive(Serialize)]
pub struct RollbackToMessageOutput {
    /// Runs whose workspace changes were rolled back.
    pub reverted_runs: usize,
    /// Runs rolled back through a Git baseline (terminal-created files too).
    pub git_baselines: usize,
    /// Messages removed from the transcript.
    pub removed_messages: usize,
}

/// Snapshot of the transcript tail a rollback is about to remove.
#[derive(Debug, Clone)]
pub struct RollbackPlan {
    pub created_at: String,
    pub rowid: i64,
    /// Distinct `runId`s referenced by the messages from the target onward,
    /// sorted for deterministic comparison.
    pub run_ids: Vec<String>,
    pub removed_messages: i64,
}

const LIVE_ROLLBACK_RUN_STATUSES: &str =
    "'queued','running','waiting_approval','budget_extension_pending','paused'";

/// Collect everything a rollback needs from the transcript in one pass.
/// Callers hold the conversation lock so no new Run/message can be inserted
/// between this snapshot and the final truncation.
pub async fn plan_rollback(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    conversation_id: &str,
    message_id: &str,
) -> Result<RollbackPlan, String> {
    let target: Option<(String, i64)> = sqlx::query_as(
        "SELECT created_at, rowid FROM messages WHERE id = ? AND conversation_id = ?",
    )
    .bind(message_id)
    .bind(conversation_id)
    .fetch_optional(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    let Some((created_at, rowid)) = target else {
        return Err("メッセージが見つかりません".to_string());
    };

    let live: Option<String> = sqlx::query_scalar(&format!(
        "SELECT id FROM runs WHERE conversation_id = ? AND status IN ({LIVE_ROLLBACK_RUN_STATUSES}) LIMIT 1"
    ))
    .bind(conversation_id)
    .fetch_optional(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    if live.is_some() {
        return Err("実行中のRunがあるため巻き戻せません。先に停止してください。".to_string());
    }

    // Runs represented by the messages that will be removed (including the
    // target's own Run, which may have started with an earlier user message).
    let mut run_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(data, '$.runId') FROM messages \
         WHERE conversation_id = ? \
           AND (created_at > ? OR (created_at = ? AND rowid >= ?)) \
           AND json_extract(data, '$.runId') IS NOT NULL",
    )
    .bind(conversation_id)
    .bind(&created_at)
    .bind(&created_at)
    .bind(rowid)
    .fetch_all(pool)
    .await
    .map_err(crate::error::cmd_err)?;
    run_ids.sort();
    run_ids.dedup();

    let removed_messages: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ? \
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))",
    )
    .bind(conversation_id)
    .bind(&created_at)
    .bind(&created_at)
    .bind(rowid)
    .fetch_one(pool)
    .await
    .map_err(crate::error::cmd_err)?;

    Ok(RollbackPlan {
        created_at,
        rowid,
        run_ids,
        removed_messages,
    })
}

/// Truncate a planned rollback only if the transcript tail is still exactly
/// what [`plan_rollback`] saw and no Run has become live in the meantime.
/// A mismatch returns an error and leaves the transcript untouched so a newly
/// added Run/message is never deleted without its workspace being reverted.
pub async fn truncate_rollback(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    conversation_id: &str,
    plan: &RollbackPlan,
) -> Result<(), String> {
    let mut tx = pool.begin().await.map_err(crate::error::cmd_err)?;
    let live: Option<String> = sqlx::query_scalar(&format!(
        "SELECT id FROM runs WHERE conversation_id = ? AND status IN ({LIVE_ROLLBACK_RUN_STATUSES}) LIMIT 1"
    ))
    .bind(conversation_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(crate::error::cmd_err)?;
    if live.is_some() {
        return Err("実行中のRunがあるため巻き戻せません。先に停止してください。".to_string());
    }
    let mut current_run_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(data, '$.runId') FROM messages \
         WHERE conversation_id = ? \
           AND (created_at > ? OR (created_at = ? AND rowid >= ?)) \
           AND json_extract(data, '$.runId') IS NOT NULL",
    )
    .bind(conversation_id)
    .bind(&plan.created_at)
    .bind(&plan.created_at)
    .bind(plan.rowid)
    .fetch_all(&mut *tx)
    .await
    .map_err(crate::error::cmd_err)?;
    current_run_ids.sort();
    current_run_ids.dedup();
    let current_messages: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ? \
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))",
    )
    .bind(conversation_id)
    .bind(&plan.created_at)
    .bind(&plan.created_at)
    .bind(plan.rowid)
    .fetch_one(&mut *tx)
    .await
    .map_err(crate::error::cmd_err)?;
    if current_run_ids != plan.run_ids || current_messages != plan.removed_messages {
        return Err("巻き戻し中に会話が更新されたため、会話履歴は変更していません".to_string());
    }
    truncate_messages_from(&mut tx, conversation_id, &plan.created_at, plan.rowid).await?;
    tx.commit().await.map_err(crate::error::cmd_err)?;
    Ok(())
}

/// Roll the conversation and workspace back to just before `message_id`.
///
/// Every message from the target onward is removed together with its Runs,
/// and the workspace is restored to the earliest affected Run's baseline (the
/// pre-Run snapshot captured for rollback). Runs without a Git baseline fall
/// back to the engine's in-memory edit/files checkpoints. Refuses while a Run
/// in the conversation is still live so a rollback cannot race an active
/// agent writing files.
#[tauri::command]
pub async fn rollback_to_message(
    state: State<'_, AppState>,
    input: RollbackToMessageInput,
) -> Result<RollbackToMessageOutput, String> {
    // Hold the same per-conversation lock as `dispatch`, so no new Run or
    // message can be inserted while the workspace is reverted and the tail is
    // truncated. Without it a Run started during the revert was deleted
    // un-reverted by `truncate_messages_from`.
    let _conversation_guard = state.lock_conversation(&input.conversation_id).await;
    let pool = state.storage.pool();
    let plan = plan_rollback(pool, &input.conversation_id, &input.message_id).await?;

    // Resolve each Run's creation time for newest-first revert ordering. A DB
    // failure must abort the rollback before truncation, not silently skip a
    // Run whose workspace was never reverted.
    let mut ordered: Vec<(Uuid, String)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for raw in &plan.run_ids {
        if let Ok(id) = Uuid::parse_str(raw.trim()) {
            match sqlx::query_scalar::<_, String>("SELECT created_at FROM runs WHERE id = ?")
                .bind(id.to_string())
                .fetch_optional(pool)
                .await
            {
                Ok(Some(created)) => ordered.push((id, created)),
                Ok(None) => {}
                Err(err) => errors.push(format!("run {raw}: {}", crate::error::cmd_err(err))),
            }
        }
    }
    ordered.sort_by(|a, b| a.1.cmp(&b.1));

    // Revert newest first so the earliest affected Run's baseline is the
    // final workspace state (restoring a whole worktree snapshot).
    let mut reverted_runs = 0usize;
    let mut git_baselines = 0usize;
    for (run_id, _) in ordered.into_iter().rev() {
        let mut touched = 0usize;
        match crate::workspace_baseline::revert(pool, run_id).await {
            Ok(count) => {
                if count > 0 {
                    git_baselines += 1;
                    touched += count;
                }
            }
            Err(err) => {
                errors.push(format!("run {run_id}: {err}"));
            }
        }
        match state.engine.revert_run(run_id).await {
            Ok(count) => touched += count,
            Err(err) => {
                errors.push(format!("run {run_id}: {}", crate::error::cmd_err(err)));
            }
        }
        if touched > 0 {
            reverted_runs += 1;
        }
    }
    // Never truncate the transcript while the workspace may still hold the
    // agent's edits: a "successful" rollback whose files did not move is worse
    // than a visible failure. Some earlier runs may already have been reverted
    // (the loop tries every affected run), so say so explicitly.
    if !errors.is_empty() {
        let detail = errors.join(" / ");
        tracing::warn!(%detail, "rollback: workspace could not be fully restored");
        return Err(format!(
            "ワークスペースを完全に元に戻せなかったため、会話履歴は変更していません: {detail}"
        ));
    }

    // Re-check the live-run state and the exact tail contents right before
    // deleting; a concurrent writer makes this fail safe instead of deleting
    // an un-reverted Run/message.
    truncate_rollback(pool, &input.conversation_id, &plan).await?;

    // Message previews / search index change after a truncation.
    state
        .spotlight
        .schedule(SpotlightKind::Conversation, &input.conversation_id)
        .await;

    Ok(RollbackToMessageOutput {
        reverted_runs,
        git_baselines,
        removed_messages: plan.removed_messages.max(0) as usize,
    })
}

/// Delete every row that hangs off a Run, in foreign-key dependency order.
///
/// `PRAGMA foreign_keys` is ON for every sqlx 0.8 connection (see
/// `storage/tests/fk.rs`), and the schema declares `approvals.tool_call_id →
/// tool_calls`, `tool_calls.run_id → runs` and friends. Deleting `runs` (or
/// `tool_calls` first) therefore fails with `FOREIGN KEY constraint failed`
/// for any run that ever made a tool call.
///
/// `scheduled_runs.run_id` and `memory_action_events.run_id` are nullable and
/// carry history of their own, so they are unlinked rather than deleted;
/// `memory_processing_jobs.run_id` is `NOT NULL` and has nothing to say once
/// the run is gone, so it goes.
///
/// Takes a connection so the caller can compose this inside their own
/// transaction.
pub async fn delete_run_cascade(
    conn: &mut sqlx::SqliteConnection,
    run_id: &str,
) -> Result<(), String> {
    // The rollback ref is anchored in the workspace repository, so it must be
    // dropped while the `runs` row still says which repository that is.
    crate::workspace_baseline::forget_ref(conn, run_id).await;
    // Leaf-first: approvals reference tool_calls, both reference runs.
    for (table, column) in [
        ("approvals", "run_id"),
        ("tool_calls", "run_id"),
        ("run_events", "run_id"),
        ("run_checkpoints", "run_id"),
        ("memory_processing_jobs", "run_id"),
    ] {
        sqlx::query(&format!("DELETE FROM {table} WHERE {column} = ?"))
            .bind(run_id)
            .execute(&mut *conn)
            .await
            .map_err(crate::error::cmd_err)?;
    }
    for (table, column) in [
        ("scheduled_runs", "run_id"),
        ("memory_action_events", "run_id"),
    ] {
        sqlx::query(&format!(
            "UPDATE {table} SET {column} = NULL WHERE {column} = ?"
        ))
        .bind(run_id)
        .execute(&mut *conn)
        .await
        .map_err(crate::error::cmd_err)?;
    }
    sqlx::query("DELETE FROM runs WHERE id = ?")
        .bind(run_id)
        .execute(&mut *conn)
        .await
        .map_err(crate::error::cmd_err)?;
    Ok(())
}

/// Erase every trace of a temporary Run: its transcript, the attachments and
/// images embedded in those message rows, its tool calls, events, checkpoints
/// and finally the Run row itself.
///
/// When `delete_conversation` is set the conversation was created for this one
/// turn (it had no earlier messages), so it is removed as well. Otherwise the
/// surrounding thread is kept and only this turn disappears.
///
/// Messages are matched on the `runId` the Engine stamps into every persisted
/// row, so a concurrent or later turn in the same conversation is untouched.
pub async fn purge_temporary_run(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    conversation_id: &str,
    run_id: &str,
    delete_conversation: bool,
) -> Result<(), String> {
    let mut tx = pool.begin().await.map_err(crate::error::cmd_err)?;

    delete_run_cascade(&mut tx, run_id).await?;

    if delete_conversation {
        // The whole thread goes away: remove every message (including
        // activity rows and legacy rows with no `runId`) and their feedback
        // first, otherwise the conversation delete hits a FOREIGN KEY failure
        // or leaves orphans behind.
        sqlx::query(
            "DELETE FROM message_feedback WHERE message_id IN \
             (SELECT id FROM messages WHERE conversation_id = ?)",
        )
        .bind(conversation_id)
        .execute(&mut *tx)
        .await
        .map_err(crate::error::cmd_err)?;

        sqlx::query("DELETE FROM messages WHERE conversation_id = ?")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await
            .map_err(crate::error::cmd_err)?;

        sqlx::query("DELETE FROM conversations WHERE id = ?")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await
            .map_err(crate::error::cmd_err)?;

        tx.commit().await.map_err(crate::error::cmd_err)?;
        return Ok(());
    }

    // `message_feedback.message_id` → `messages.id`, so feedback goes first.
    sqlx::query(
        "DELETE FROM message_feedback WHERE message_id IN \
         (SELECT id FROM messages WHERE conversation_id = ? AND json_extract(data, '$.runId') = ?)",
    )
    .bind(conversation_id)
    .bind(run_id)
    .execute(&mut *tx)
    .await
    .map_err(crate::error::cmd_err)?;

    sqlx::query(
        "DELETE FROM messages WHERE conversation_id = ? AND json_extract(data, '$.runId') = ?",
    )
    .bind(conversation_id)
    .bind(run_id)
    .execute(&mut *tx)
    .await
    .map_err(crate::error::cmd_err)?;

    tx.commit().await.map_err(crate::error::cmd_err)?;
    Ok(())
}

/// Delete the target message and everything chronologically after it, plus the
/// Runs whose transcripts those messages made up.
///
/// Runs are keyed to the conversation, not the message, so their rows would
/// otherwise survive with no transcript and keep showing up in the activity
/// panel with nothing behind them. `message_feedback`, run events, checkpoints,
/// tool calls and approvals reference those rows and are cleared with them by
/// [`delete_run_cascade`] — they must be, because the foreign keys *are*
/// enforced.
///
/// `pub` so integration tests can exercise the branch-and-regenerate
/// truncation without standing up the full `AppState`.
///
/// Takes the caller's connection so the deletion runs inside a transaction the
/// caller controls: a failure part-way through leaves the transcript untouched
/// rather than half-deleted.
pub async fn truncate_messages_from(
    conn: &mut sqlx::SqliteConnection,
    conversation_id: &str,
    created_at: &str,
    rowid: i64,
) -> Result<(), String> {
    use sqlx::Row;
    let rows = sqlx::query(
        "SELECT json_extract(data, '$.runId') AS run_id FROM messages \
         WHERE conversation_id = ? \
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))",
    )
    .bind(conversation_id)
    .bind(created_at)
    .bind(created_at)
    .bind(rowid)
    .fetch_all(&mut *conn)
    .await
    .map_err(crate::error::cmd_err)?;
    let run_ids: Vec<String> = rows
        .iter()
        .filter_map(|row| row.try_get::<String, _>("run_id").ok())
        .collect();
    // `message_feedback.message_id` references `messages(id)`: it has to go
    // before the messages it is attached to, or the delete is rejected.
    sqlx::query(
        "DELETE FROM message_feedback WHERE message_id IN \
         (SELECT id FROM messages WHERE conversation_id = ? \
          AND (created_at > ? OR (created_at = ? AND rowid >= ?)))",
    )
    .bind(conversation_id)
    .bind(created_at)
    .bind(created_at)
    .bind(rowid)
    .execute(&mut *conn)
    .await
    .map_err(crate::error::cmd_err)?;
    for run_id in &run_ids {
        delete_run_cascade(conn, run_id).await?;
    }
    sqlx::query(
        "DELETE FROM messages WHERE conversation_id = ? \
         AND (created_at > ? OR (created_at = ? AND rowid >= ?))",
    )
    .bind(conversation_id)
    .bind(created_at)
    .bind(created_at)
    .bind(rowid)
    .execute(&mut *conn)
    .await
    .map_err(crate::error::cmd_err)?;
    Ok(())
}
