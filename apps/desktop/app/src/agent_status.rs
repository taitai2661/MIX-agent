//! App-side glue for live agent status: one watcher over the Run Engine's
//! milestone stream, storage-backed metadata for each Run, the shared
//! snapshot, tray rendering, panel broadcasts and desktop notifications.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use mixd_core::agent_status::{
    AgentPhase, AgentRunProgress, AgentStatusReducer, AgentStatusSnapshot, ApprovalPromptInfo,
    QuestionOptionInfo, QuestionPromptInfo, RiskInfo, RunMeta,
};
use mixd_core::runs::engine::{RunEngine, RunEvent};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use uuid::Uuid;

/// Emitted to the WebView(s) when the tray / panel asks to open a thread.
pub const EVT_OPEN_RUN: &str = "tray://open-run";
/// Broadcast whenever the aggregate snapshot changes visibly.
pub const EVT_STATUS_CHANGED: &str = "agent_status://changed";
const NOTIFICATION_TARGET_TTL: Duration = Duration::from_secs(120);
const TICK_SECS: u64 = 15;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenTarget {
    pub run_id: Option<String>,
    pub conversation_id: Option<String>,
    pub title: Option<String>,
    pub mode: Option<String>,
    pub approval_id: Option<String>,
    pub question_id: Option<String>,
}

impl OpenTarget {
    pub fn is_empty(&self) -> bool {
        self.run_id.is_none() && self.conversation_id.is_none()
    }
}

/// Shared, Tauri-managed state. The watcher writes `snapshot` and the language;
/// commands, the tray and the panel read it.
pub struct AgentStatusState {
    snapshot: StdRwLock<AgentStatusSnapshot>,
    language: StdRwLock<String>,
    pending_open: StdMutex<Option<OpenTarget>>,
    notification_target: StdMutex<Option<(OpenTarget, Instant)>>,
    tray_menu_signature: StdMutex<String>,
}

impl AgentStatusState {
    pub fn new(language: &str) -> Self {
        Self {
            snapshot: StdRwLock::new(AgentStatusSnapshot {
                generated_at: Utc::now(),
                ..Default::default()
            }),
            language: StdRwLock::new(if language == "ja" { "ja" } else { "en" }.to_string()),
            pending_open: StdMutex::new(None),
            notification_target: StdMutex::new(None),
            tray_menu_signature: StdMutex::new(String::new()),
        }
    }

    pub fn snapshot(&self) -> AgentStatusSnapshot {
        self.snapshot
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    fn replace_snapshot(&self, snapshot: AgentStatusSnapshot) -> bool {
        let mut guard = self.snapshot.write().unwrap_or_else(|err| err.into_inner());
        let changed = guard.runs != snapshot.runs || guard.recent != snapshot.recent;
        *guard = snapshot;
        changed
    }

    pub fn language(&self) -> String {
        self.language
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    pub fn set_language(&self, language: &str) {
        let mut guard = self.language.write().unwrap_or_else(|err| err.into_inner());
        *guard = if language == "ja" { "ja" } else { "en" }.to_string();
    }

    pub fn target_for_run(&self, run_id: Uuid) -> Option<OpenTarget> {
        let snapshot = self.snapshot();
        let run = snapshot
            .runs
            .iter()
            .chain(snapshot.recent.iter())
            .find(|run| run.run_id == run_id)?;
        Some(OpenTarget {
            run_id: Some(run.run_id.to_string()),
            conversation_id: run.conversation_id.map(|id| id.to_string()),
            title: (!run.title.is_empty()).then(|| run.title.clone()),
            mode: (!run.mode.is_empty()).then(|| run.mode.clone()),
            approval_id: run
                .pending_approval
                .as_ref()
                .map(|prompt| prompt.approval_id.clone()),
            question_id: run
                .pending_question
                .as_ref()
                .map(|prompt| prompt.question_id.clone()),
        })
    }

    pub fn set_pending_open(&self, target: Option<OpenTarget>) {
        *self
            .pending_open
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = target;
    }

    pub fn take_pending_open(&self) -> Option<OpenTarget> {
        self.pending_open
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .take()
    }

    pub fn set_notification_target(&self, target: OpenTarget) {
        *self
            .notification_target
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = Some((target, Instant::now()));
    }

    pub fn clear_notification_target(&self) {
        *self
            .notification_target
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = None;
    }

    pub fn take_fresh_notification_target(&self) -> Option<OpenTarget> {
        let mut guard = self
            .notification_target
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        match guard.as_ref() {
            Some((target, at)) if at.elapsed() <= NOTIFICATION_TARGET_TTL => {
                let target = target.clone();
                *guard = None;
                Some(target)
            }
            Some(_) => {
                *guard = None;
                None
            }
            None => None,
        }
    }

    pub fn set_tray_menu_signature(&self, signature: String) {
        *self
            .tray_menu_signature
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = signature;
    }

    /// Returns true when `signature` differs from the last rendered menu.
    pub fn tray_menu_signature_changed(&self, signature: &str) -> bool {
        let mut guard = self
            .tray_menu_signature
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if guard.as_str() == signature {
            return false;
        }
        *guard = signature.to_string();
        true
    }
}

/// Show/focus the main window and ask its WebView to navigate to `target`.
///
/// A missing or default target only brings the app forward. The pending copy
/// covers a WebView that is not mounted yet (hidden at login, cold start).
pub fn open_target<R: Runtime>(app: &AppHandle<R>, target: OpenTarget) {
    let Some(state) = app.try_state::<AgentStatusState>() else {
        return;
    };
    state.clear_notification_target();
    if !target.is_empty() {
        state.set_pending_open(Some(target.clone()));
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if !target.is_empty() {
        let _ = app.emit_to("main", EVT_OPEN_RUN, &target);
    }
    crate::tray_panel::hide(app);
}

/// Bring the application forward; `target` optionally navigates somewhere.
pub fn open_main_window<R: Runtime>(app: &AppHandle<R>, target: Option<OpenTarget>) {
    open_target(app, target.unwrap_or_default());
}

/// Deliver a pending notification click target to the window that just gained
/// focus. Called from the global window-event hook.
pub fn on_window_focused<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if label == crate::tray_panel::PANEL_LABEL {
        return;
    }
    let Some(state) = app.try_state::<AgentStatusState>() else {
        return;
    };
    if let Some(target) = state.take_fresh_notification_target() {
        let _ = app.emit_to(label, EVT_OPEN_RUN, &target);
    }
    // A Live Activity start deferred while the app was in the background can
    // now be attempted because the app is active.
    crate::live_activity::on_app_active(app);
}

/// Spawn the single status watcher. Safe to call once from `setup`.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<crate::AppState>();
        let engine = state.engine.clone();
        let pool = state.storage.pool().clone();
        // Subscribe before the initial DB read so nothing started during the
        // read can fall into the gap.
        let mut receiver = engine.subscribe_milestones();
        let mut reducer = AgentStatusReducer::new();
        resync(&engine, &pool, &mut reducer).await;
        publish(&handle, &reducer, true);

        let mut ticker = tokio::time::interval(Duration::from_secs(TICK_SECS));
        ticker.tick().await;
        let mut meta_resolved: HashSet<Uuid> = HashSet::new();
        let mut notified: HashSet<String> = HashSet::new();

        loop {
            tokio::select! {
                biased;
                message = receiver.recv() => {
                    match message {
                        Ok(event) => {
                            handle_event(
                                &handle,
                                &pool,
                                &mut reducer,
                                &mut meta_resolved,
                                &mut notified,
                                event,
                            )
                            .await;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!(skipped, "agent status watcher lagged; resyncing");
                            resync(&engine, &pool, &mut reducer).await;
                            publish(&handle, &reducer, true);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = ticker.tick() => {
                    let now = Utc::now();
                    let pending: HashSet<String> = engine
                        .executor
                        .list_pending()
                        .await
                        .into_iter()
                        .map(|prompt| prompt.approval_id)
                        .collect();
                    let mut changed = reducer.reconcile_approvals(&pending, now);
                    changed |= reducer.prune(now);
                    if changed {
                        publish(&handle, &reducer, false);
                    }
                    // Retry a deferred Live Activity start and refresh its
                    // stale date even when no new milestone arrived.
                    crate::live_activity::tick(&handle);
                }
            }
        }
    });
}

async fn handle_event<R: Runtime>(
    app: &AppHandle<R>,
    pool: &sqlx::SqlitePool,
    reducer: &mut AgentStatusReducer,
    meta_resolved: &mut HashSet<Uuid>,
    notified: &mut HashSet<String>,
    event: RunEvent,
) {
    let run_id = event.run_id;
    let terminal_status = event.kind == "status"
        && event
            .data
            .get("status")
            .and_then(|value| value.as_str())
            .is_some_and(|status| {
                matches!(status, "completed" | "failed" | "cancelled" | "interrupted")
            });

    if !meta_resolved.contains(&run_id) || terminal_status {
        if let Some(meta) = load_run_meta(pool, run_id).await {
            reducer.apply_meta(run_id, meta, event.created_at);
        }
        meta_resolved.insert(run_id);
    }

    let changed = reducer.apply(&event);
    maybe_notify(app, reducer, &event, notified);
    if changed {
        publish(app, reducer, false);
    }
}

async fn resync(engine: &RunEngine, pool: &sqlx::SqlitePool, reducer: &mut AgentStatusReducer) {
    let now = Utc::now();
    match load_active_runs(pool, engine).await {
        Ok(runs) => {
            reducer.sync_active(runs, now);
        }
        Err(err) => {
            tracing::warn!(%err, "could not load active runs for the agent status snapshot");
        }
    }
    reducer.prune(now);
}

fn publish<R: Runtime>(app: &AppHandle<R>, reducer: &AgentStatusReducer, force: bool) {
    let snapshot = reducer.snapshot(Utc::now());
    let Some(state) = app.try_state::<AgentStatusState>() else {
        return;
    };
    let changed = state.replace_snapshot(snapshot.clone());
    if !changed && !force {
        return;
    }
    let language = state.language();
    crate::tray::render(app, &snapshot, &language);
    let _ = app.emit(EVT_STATUS_CHANGED, &snapshot);
    crate::live_activity::refresh(app);
}

fn notify_target(
    run: Option<&AgentRunProgress>,
    run_id: Uuid,
    approval_id: Option<String>,
    question_id: Option<String>,
) -> OpenTarget {
    OpenTarget {
        run_id: Some(run_id.to_string()),
        conversation_id: run
            .and_then(|run| run.conversation_id)
            .map(|id| id.to_string()),
        title: run
            .map(|run| run.title.trim().to_string())
            .filter(|title| !title.is_empty()),
        mode: run
            .map(|run| run.mode.clone())
            .filter(|mode| !mode.is_empty()),
        approval_id,
        question_id,
    }
}

fn thread_name(run: Option<&AgentRunProgress>, language: &str) -> String {
    let title = run.map(|run| run.title.trim()).unwrap_or("");
    if !title.is_empty() {
        return mixd_core::redact::truncate(title, 80);
    }
    if language == "ja" {
        "無題のスレッド".to_string()
    } else {
        "Untitled thread".to_string()
    }
}

fn maybe_notify<R: Runtime>(
    app: &AppHandle<R>,
    reducer: &AgentStatusReducer,
    event: &RunEvent,
    notified: &mut HashSet<String>,
) {
    let Some(state) = app.try_state::<AgentStatusState>() else {
        return;
    };
    let language = state.language();
    let run = reducer.run(event.run_id);

    let (key, title, body, target) = match event.kind.as_str() {
        "tool_approval_requested" => {
            let approval_id = event
                .data
                .get("approval_id")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string();
            let tool = event
                .data
                .get("name")
                .and_then(|value| value.as_str())
                .unwrap_or("tool");
            let key = format!(
                "approval:{}",
                if approval_id.is_empty() {
                    event
                        .data
                        .get("tool_call_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                } else {
                    approval_id.as_str()
                }
            );
            let (title, body) =
                crate::push::approval_requested(&language, &thread_name(run, &language), tool);
            let target = notify_target(
                run,
                event.run_id,
                (!approval_id.is_empty()).then_some(approval_id),
                None,
            );
            (key, title, body, target)
        }
        "question_requested" => {
            let question_id = event
                .data
                .get("question_id")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string();
            let question = event
                .data
                .get("question")
                .and_then(|value| value.as_str())
                .unwrap_or_default();
            let key = format!(
                "question:{}",
                if question_id.is_empty() {
                    format!("{}-{}", event.run_id, event.sequence)
                } else {
                    question_id.clone()
                }
            );
            let (title, body) =
                crate::push::question_requested(&language, &thread_name(run, &language), question);
            let target = notify_target(
                run,
                event.run_id,
                None,
                (!question_id.is_empty()).then_some(question_id),
            );
            (key, title, body, target)
        }
        "budget_extension_requested" => {
            let key = format!("budget:{}:{}", event.run_id, event.sequence);
            let (title, body) =
                crate::push::budget_requested(&language, &thread_name(run, &language));
            let target = notify_target(run, event.run_id, None, None);
            (key, title, body, target)
        }
        "status" => match event.data.get("status").and_then(|value| value.as_str()) {
            Some("completed") => {
                let key = format!("completed:{}:{}", event.run_id, event.sequence);
                let summary = run
                    .and_then(|run| run.summary.as_deref())
                    .unwrap_or_default();
                let (title, body) =
                    crate::push::run_completed(&language, &thread_name(run, &language), summary);
                let target = notify_target(run, event.run_id, None, None);
                (key, title, body, target)
            }
            Some("failed") => {
                let key = format!("failed:{}:{}", event.run_id, event.sequence);
                let error = run
                    .and_then(|run| run.last_error.as_deref())
                    .or_else(|| event.data.get("error").and_then(|value| value.as_str()))
                    .unwrap_or_default();
                let (title, body) =
                    crate::push::run_failed(&language, &thread_name(run, &language), error);
                let target = notify_target(run, event.run_id, None, None);
                (key, title, body, target)
            }
            _ => return,
        },
        _ => return,
    };

    if !notified.insert(key) {
        return;
    }
    if crate::push::notify(app, &title, &body) {
        state.set_notification_target(target);
    }
}

fn parse_datetime(raw: Option<String>) -> Option<DateTime<Utc>> {
    raw.and_then(|value| DateTime::parse_from_rfc3339(&value).ok())
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_risk(value: Option<&serde_json::Value>) -> Option<RiskInfo> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    serde_json::from_value::<RiskInfo>(value.clone()).ok()
}

fn parse_question_prompt(data: &serde_json::Value, asked_at: DateTime<Utc>) -> QuestionPromptInfo {
    let options = data
        .get("options")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let label = item.get("label").and_then(|value| value.as_str())?;
                    let description = item
                        .get("description")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default();
                    Some(QuestionOptionInfo {
                        label: label.to_string(),
                        description: description.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    QuestionPromptInfo {
        question_id: data
            .get("question_id")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string(),
        question: data
            .get("question")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string(),
        options,
        multi_select: data
            .get("multi_select")
            .and_then(|value| value.as_bool())
            .unwrap_or(false),
        recommended: data
            .get("recommended")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        timeout_secs: data.get("timeout_secs").and_then(|value| value.as_u64()),
        asked_at: Some(asked_at),
    }
}

async fn load_pending_question(
    pool: &sqlx::SqlitePool,
    run_id: Uuid,
) -> Option<QuestionPromptInfo> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT kind, data FROM run_events \
          WHERE run_id = ? AND kind IN ('question_requested', 'question_resolved') \
          ORDER BY sequence ASC",
    )
    .bind(run_id.to_string())
    .fetch_all(pool)
    .await
    .ok()?;
    let mut pending: Option<QuestionPromptInfo> = None;
    for (kind, raw) in rows {
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if kind == "question_requested" {
            pending = Some(parse_question_prompt(&data, Utc::now()));
        } else if kind == "question_resolved" {
            let id = data
                .get("question_id")
                .and_then(|value| value.as_str())
                .unwrap_or_default();
            if pending
                .as_ref()
                .is_some_and(|prompt| id.is_empty() || prompt.question_id == id)
            {
                pending = None;
            }
        }
    }
    pending
}

async fn load_active_runs(
    pool: &sqlx::SqlitePool,
    engine: &RunEngine,
) -> Result<Vec<AgentRunProgress>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT r.id AS id, r.conversation_id AS conversation_id, \
                COALESCE(json_extract(c.data, '$.title'), '') AS title, \
                COALESCE(json_extract(r.data, '$.mode'), 'chat') AS mode, \
                COALESCE(json_extract(r.data, '$.modelId'), '') AS model_id, \
                r.status AS status, \
                COALESCE(json_extract(r.data, '$.updatedAt'), r.created_at) AS updated_at, \
                COALESCE(json_extract(r.data, '$.startedAt'), r.created_at) AS started_at, \
                COALESCE(json_extract(r.data, '$.stepCount'), 0) AS step_count, \
                COALESCE(json_extract(r.data, '$.toolCallCount'), 0) AS tool_call_count, \
                COALESCE(json_extract(r.data, '$.usage.inputTokens'), 0) AS input_tokens, \
                COALESCE(json_extract(r.data, '$.usage.outputTokens'), 0) AS output_tokens, \
                COALESCE(json_extract(r.data, '$.usage.cacheReadTokens'), 0) AS cache_read_tokens, \
                COALESCE(json_extract(r.data, '$.usage.cacheWriteTokens'), 0) AS cache_write_tokens, \
                json_extract(r.data, '$.usage.estimatedCostUsd') AS estimated_cost_usd, \
                COALESCE(json_extract(r.data, '$.usage.contextTokens'), 0) AS context_tokens, \
                COALESCE(json_extract(r.data, '$.usage.contextWindow'), 0) AS context_window \
           FROM runs r LEFT JOIN conversations c ON c.id = r.conversation_id \
          WHERE r.status IN ('queued', 'running', 'waiting_approval', 'budget_extension_pending') \
          ORDER BY COALESCE(json_extract(r.data, '$.updatedAt'), r.created_at) ASC \
          LIMIT 40",
    )
    .fetch_all(pool)
    .await?;

    let mut runs: Vec<AgentRunProgress> = Vec::with_capacity(rows.len());
    let now = Utc::now();
    for row in rows {
        let raw_id: String = row.try_get("id").unwrap_or_default();
        let Ok(run_id) = Uuid::parse_str(&raw_id) else {
            continue;
        };
        let conversation_id = row
            .try_get::<Option<String>, _>("conversation_id")
            .ok()
            .flatten()
            .and_then(|value| Uuid::parse_str(&value).ok());
        let status: String = row.try_get("status").unwrap_or_default();
        let model_id = row
            .try_get::<String, _>("model_id")
            .ok()
            .filter(|value| !value.is_empty());
        let phase = match status.as_str() {
            "queued" => AgentPhase::Queued,
            "waiting_approval" => AgentPhase::WaitingApproval,
            "budget_extension_pending" => AgentPhase::BudgetExtensionPending,
            _ => AgentPhase::Thinking,
        };
        let mut run = AgentRunProgress {
            run_id,
            conversation_id,
            title: row.try_get::<String, _>("title").unwrap_or_default(),
            mode: row.try_get::<String, _>("mode").unwrap_or_default(),
            model_id,
            phase,
            step_count: row.try_get::<i64, _>("step_count").unwrap_or(0).max(0) as u32,
            tool_call_count: row.try_get::<i64, _>("tool_call_count").unwrap_or(0).max(0) as u32,
            started_at: parse_datetime(
                row.try_get::<Option<String>, _>("started_at")
                    .ok()
                    .flatten(),
            ),
            updated_at: parse_datetime(
                row.try_get::<Option<String>, _>("updated_at")
                    .ok()
                    .flatten(),
            )
            .unwrap_or(now),
            input_tokens: row.try_get::<i64, _>("input_tokens").unwrap_or(0).max(0) as u64,
            output_tokens: row.try_get::<i64, _>("output_tokens").unwrap_or(0).max(0) as u64,
            cache_read_tokens: row
                .try_get::<i64, _>("cache_read_tokens")
                .unwrap_or(0)
                .max(0) as u64,
            cache_write_tokens: row
                .try_get::<i64, _>("cache_write_tokens")
                .unwrap_or(0)
                .max(0) as u64,
            estimated_cost_usd: row
                .try_get::<Option<f64>, _>("estimated_cost_usd")
                .ok()
                .flatten(),
            context_tokens: row.try_get::<i64, _>("context_tokens").unwrap_or(0).max(0) as u64,
            context_window: row.try_get::<i64, _>("context_window").unwrap_or(0).max(0) as u32,
            ..Default::default()
        };
        if run.started_at.is_none() {
            run.started_at = Some(run.updated_at);
        }
        // Recover an open question: the database stores it as waiting_approval
        // too, but the status event that opened it may predate this process.
        if matches!(status.as_str(), "waiting_approval" | "running") {
            if let Some(prompt) = load_pending_question(pool, run_id).await {
                run.pending_question = Some(prompt);
                run.phase = AgentPhase::WaitingQuestion;
            }
        }
        runs.push(run);
    }

    // Pending approvals live in the executor's memory; attach them so a
    // process that starts while a prompt is open still shows the right state.
    let pending = engine.executor.list_pending().await;
    if !pending.is_empty() {
        let mut by_run: HashMap<Uuid, ApprovalPromptInfo> = HashMap::new();
        for prompt in pending {
            let risk = prompt
                .risk
                .as_ref()
                .and_then(|risk| serde_json::to_value(risk).ok())
                .and_then(|value| serde_json::from_value::<RiskInfo>(value).ok());
            by_run.insert(
                prompt.run_id,
                ApprovalPromptInfo {
                    approval_id: prompt.approval_id,
                    tool_call_id: prompt.tool_call_id,
                    tool_name: prompt.tool_name,
                    arguments: prompt.arguments,
                    expires_at: Some(prompt.expires_at.with_timezone(&Utc)),
                    risk,
                    requested_at: Some(prompt.created_at.with_timezone(&Utc)),
                },
            );
        }
        for run in &mut runs {
            if let Some(approval) = by_run.remove(&run.run_id) {
                run.pending_approval = Some(approval);
                run.phase = AgentPhase::WaitingApproval;
                run.current_tool = None;
            }
        }
    }
    Ok(runs)
}

async fn load_run_meta(pool: &sqlx::SqlitePool, run_id: Uuid) -> Option<RunMeta> {
    let row = sqlx::query(
        "SELECT r.conversation_id AS conversation_id, \
                COALESCE(json_extract(c.data, '$.title'), '') AS title, \
                COALESCE(json_extract(r.data, '$.mode'), 'chat') AS mode, \
                COALESCE(json_extract(r.data, '$.modelId'), '') AS model_id, \
                COALESCE(json_extract(r.data, '$.updatedAt'), r.created_at) AS updated_at, \
                COALESCE(json_extract(r.data, '$.startedAt'), r.created_at) AS started_at, \
                COALESCE(json_extract(r.data, '$.stepCount'), 0) AS step_count, \
                COALESCE(json_extract(r.data, '$.toolCallCount'), 0) AS tool_call_count, \
                COALESCE(json_extract(r.data, '$.usage.inputTokens'), 0) AS input_tokens, \
                COALESCE(json_extract(r.data, '$.usage.outputTokens'), 0) AS output_tokens, \
                COALESCE(json_extract(r.data, '$.usage.cacheReadTokens'), 0) AS cache_read_tokens, \
                COALESCE(json_extract(r.data, '$.usage.cacheWriteTokens'), 0) AS cache_write_tokens, \
                json_extract(r.data, '$.usage.estimatedCostUsd') AS estimated_cost_usd, \
                COALESCE(json_extract(r.data, '$.usage.contextTokens'), 0) AS context_tokens, \
                COALESCE(json_extract(r.data, '$.usage.contextWindow'), 0) AS context_window \
           FROM runs r LEFT JOIN conversations c ON c.id = r.conversation_id \
          WHERE r.id = ?",
    )
    .bind(run_id.to_string())
    .fetch_optional(pool)
    .await
    .ok()??;

    let model_id = row
        .try_get::<String, _>("model_id")
        .ok()
        .filter(|value| !value.is_empty());
    Some(RunMeta {
        conversation_id: row
            .try_get::<Option<String>, _>("conversation_id")
            .ok()
            .flatten()
            .and_then(|value| Uuid::parse_str(&value).ok()),
        title: row.try_get::<String, _>("title").unwrap_or_default(),
        mode: row.try_get::<String, _>("mode").unwrap_or_default(),
        model_id,
        started_at: parse_datetime(
            row.try_get::<Option<String>, _>("started_at")
                .ok()
                .flatten(),
        ),
        updated_at: parse_datetime(
            row.try_get::<Option<String>, _>("updated_at")
                .ok()
                .flatten(),
        ),
        step_count: Some(row.try_get::<i64, _>("step_count").unwrap_or(0).max(0) as u32),
        tool_call_count: Some(row.try_get::<i64, _>("tool_call_count").unwrap_or(0).max(0) as u32),
        input_tokens: Some(row.try_get::<i64, _>("input_tokens").unwrap_or(0).max(0) as u64),
        output_tokens: Some(row.try_get::<i64, _>("output_tokens").unwrap_or(0).max(0) as u64),
        cache_read_tokens: Some(
            row.try_get::<i64, _>("cache_read_tokens")
                .unwrap_or(0)
                .max(0) as u64,
        ),
        cache_write_tokens: Some(
            row.try_get::<i64, _>("cache_write_tokens")
                .unwrap_or(0)
                .max(0) as u64,
        ),
        estimated_cost_usd: row
            .try_get::<Option<f64>, _>("estimated_cost_usd")
            .ok()
            .flatten(),
        context_tokens: Some(row.try_get::<i64, _>("context_tokens").unwrap_or(0).max(0) as u64),
        context_window: Some(row.try_get::<i64, _>("context_window").unwrap_or(0).max(0) as u32),
    })
}

#[allow(dead_code)]
fn _parse_risk_for_tests(value: serde_json::Value) -> Option<RiskInfo> {
    parse_risk(Some(&value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_round_trips_language_and_snapshot() {
        let state = AgentStatusState::new("ja");
        assert_eq!(state.language(), "ja");
        state.set_language("en");
        assert_eq!(state.language(), "en");
        state.set_language("fr");
        assert_eq!(state.language(), "en", "unknown languages fall back to en");
        assert!(state.take_pending_open().is_none());
        let target = OpenTarget {
            run_id: Some("r".into()),
            ..Default::default()
        };
        state.set_pending_open(Some(target.clone()));
        assert_eq!(state.take_pending_open(), Some(target));
        assert!(state.take_pending_open().is_none());
    }

    #[test]
    fn notification_target_expires_and_is_consumed_once() {
        let state = AgentStatusState::new("en");
        state.set_notification_target(OpenTarget {
            run_id: Some("r1".into()),
            ..Default::default()
        });
        let taken = state
            .take_fresh_notification_target()
            .expect("fresh target");
        assert_eq!(taken.run_id.as_deref(), Some("r1"));
        assert!(state.take_fresh_notification_target().is_none());
    }

    #[test]
    fn tray_signature_dedupes_identical_menus() {
        let state = AgentStatusState::new("ja");
        assert!(state.tray_menu_signature_changed("a"));
        assert!(!state.tray_menu_signature_changed("a"));
        assert!(state.tray_menu_signature_changed("b"));
    }

    #[test]
    fn parses_question_prompt_from_event() {
        let prompt = parse_question_prompt(
            &serde_json::json!({
                "question_id": "q1",
                "question": "Pick one",
                "options": [{ "label": "A", "description": "First" }, { "label": "B" }],
                "multi_select": false,
                "recommended": "A",
                "timeout_secs": 300
            }),
            Utc::now(),
        );
        assert_eq!(prompt.question_id, "q1");
        assert_eq!(prompt.options.len(), 2);
        assert_eq!(prompt.options[0].description, "First");
        assert_eq!(prompt.recommended.as_deref(), Some("A"));
        assert_eq!(prompt.timeout_secs, Some(300));
    }

    #[test]
    fn parses_risk_payload() {
        let risk = _parse_risk_for_tests(serde_json::json!({
            "level": "dangerous",
            "reasons": [{ "code": "rm_rf", "detail": "rm -rf" }]
        }))
        .expect("risk");
        assert!(risk.is_dangerous());
        assert_eq!(risk.reasons.len(), 1);
        assert!(_parse_risk_for_tests(serde_json::Value::Null).is_none());
    }
}
