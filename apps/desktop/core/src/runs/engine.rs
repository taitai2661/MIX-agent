//! Run Engine: orchestrates the per-Run state machine, drives Provider streams,
//! dispatches Tool calls, and emits the SSE-equivalent event envelope consumed
//! by the Tauri command surface.
//!
//! ```text
//! queued → running → waiting_approval → running → completed
//!                  ↘ budget_extension_pending → running / completed
//!                  ↘ interrupted / failed / cancelled
//! ```
//!
//! The loop implements the Docker edition's Agent autonomy contract:
//! per-step Tool dispatch, intermediate checkpoints, stagnation detection,
//! strict verification gating, hierarchical context summarisation, and the
//! budget-extension handshake.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

use crate::mode::Mode;
use crate::retrieval::EmbeddingSource;
use crate::runs::budget::{Budget, BudgetVerdict};
use crate::runs::checkpoint_store::CheckpointStore;
use crate::runs::mode_policy::AgentModePolicy;
use crate::runs::stagnation::{classify_tool_call, StagnationDetector};
use crate::runs::state::{RunId, RunStatus, RunUsage, RunView};
use crate::runs::verification::{
    destructive_reason, exit_code_of, mutated_paths, VerificationLedger,
};
use mixd_providers::reliability::ProviderErrorKind;
use mixd_providers::{
    AssistantToolCall, AssistantToolCallFn, BillingMode, Message, Provider, ProviderRequest,
    ReasoningControl, StreamEvent, ToolSpec, Usage,
};
use mixd_storage::Storage;
use mixd_tools::approval::ApprovalOutcome;
use mixd_tools::{ToolContext, ToolRegistry};

pub use super::events::{RunEvent, RunEventSink};

mod event_bus;
mod execute;
mod execute_budget;
mod execute_tools;
mod execute_turn;
pub use execute_turn::TurnPerformance;
mod finish;
mod helpers;
mod query;

#[derive(Clone)]

pub struct RunEngine {
    pub storage: Arc<Storage>,
    pub providers: Arc<ProviderRegistry>,
    pub tools: Arc<tokio::sync::RwLock<ToolRegistry>>,
    pub executor: Arc<mixd_tools::execute::ToolExecutor>,
    pub checkpoints: Arc<CheckpointStore>,
    pub policy: AgentModePolicy,
    pub events: Arc<broadcast::Sender<RunEvent>>,
    /// Milestone-only stream (no per-token `text` / `reasoning` deltas).
    ///
    /// The tray, notification watcher and other always-on observers used to
    /// subscribe to `events` and discard token chunks one by one; on a fast
    /// model that both woke them hundreds of times per second and made them
    /// the receiver most likely to lag. Publishing milestones separately lets
    /// those observers subscribe here instead.
    pub milestones: Arc<broadcast::Sender<RunEvent>>,
    pub sequences: Arc<tokio::sync::Mutex<HashMap<RunId, i64>>>,
    /// Streamed token events waiting to be written to `run_events` in a batch.
    ///
    /// `text` / `reasoning` arrive once per token; writing each one straight
    /// through made SQLite the bottleneck of every streamed turn (the WebView
    /// bridge was reporting `Lagged` receivers because of it). The buffer is
    /// drained on a timer, when it fills up, and — crucially — *before* any
    /// milestone event is persisted, so a Run that completes, fails or is
    /// cancelled always has its text on disk first.
    pub event_buffer: Arc<tokio::sync::Mutex<HashMap<RunId, Vec<RunEvent>>>>,
    /// Runs that already have a flush timer armed, so a timer is spawned at
    /// most once per buffering window instead of once per token.
    flush_scheduled: Arc<tokio::sync::Mutex<std::collections::HashSet<RunId>>>,
    pub active: Arc<tokio::sync::Mutex<HashMap<RunId, RunCancellation>>>,
    /// Budget-extension answers, delivered in memory by [`RunEngine::resolve_budget`].
    ///
    /// The database copy is kept for audit and for a resume across restarts;
    /// polling it was previously the only channel, which made the answer depend
    /// on a status transition that had never been persisted.
    pub budget_decisions: Arc<tokio::sync::Mutex<HashMap<RunId, bool>>>,
    /// Per-run budget waiters. A single global `Notify` woke every run waiting
    /// on any budget answer (the thundering herd); keying by `RunId` keeps the
    /// wake-up local, and [`RunEngine::release_run`] drops it with the run.
    pub budget_notifies: Arc<tokio::sync::Mutex<HashMap<RunId, Arc<tokio::sync::Notify>>>>,
    /// Files the Run is about to change, captured before the first change so
    /// the whole Run can be reverted. In memory: a restart drops the undo
    /// history, which is the honest lifetime for "undo what just happened".
    pub snapshots: Arc<tokio::sync::Mutex<SnapshotLedger>>,
    /// Content fingerprints of files the Run has read, so an edit can refuse
    /// to apply to content the model never saw.
    pub read_fingerprints:
        Arc<tokio::sync::Mutex<HashMap<RunId, HashMap<std::path::PathBuf, u64>>>>,
    /// Mid-Run user messages waiting to be folded into the next turn.
    ///
    /// A coding agent that can only be stopped, never redirected, throws away
    /// every step it has already taken when the user spots a wrong assumption.
    /// The queue is drained at each turn boundary rather than interrupted into
    /// a streaming completion, so a provider request is never cut mid-token.
    pub steering: Arc<tokio::sync::Mutex<HashMap<RunId, Vec<SteeredMessage>>>>,
    /// Monotonic stamp assigned when a message is queued. `ask_user` captures
    /// the current value when the question opens and only accepts messages
    /// queued after it, so an interjection sent before the question cannot be
    /// mistaken for its answer.
    pub steering_seq: Arc<std::sync::atomic::AtomicU64>,
    /// Per-run wake-ups for a blocked `ask_user`. `steer` notifies the waiter
    /// instead of making it poll, and `release_run` drops the entry with the run.
    pub steering_notifies: Arc<tokio::sync::Mutex<HashMap<RunId, Arc<tokio::sync::Notify>>>>,
    /// Checkpoint state restored by `resume_run`, keyed by the new (same) run
    /// id. The run loop owns its ledger/summary instances locally; keeping the
    /// restored record here makes it available to the resumed execution without
    /// mutating a request that is also the dispatch audit record.
    pub restored_checkpoints: Arc<tokio::sync::Mutex<HashMap<RunId, CheckpointState>>>,
    /// Optional embedding source resolved by the app layer (where the Keychain
    /// lives) and handed to automatic context recall for this run. `None` keeps
    /// the lexical-only path. Keyed by run so concurrent runs cannot cross-talk.
    pub embeddings: Arc<tokio::sync::Mutex<HashMap<RunId, EmbeddingSource>>>,
}

/// One queued user message, with the sequence assigned at enqueue time.
#[derive(Debug, Clone)]
pub struct SteeredMessage {
    pub seq: u64,
    pub text: String,
}

/// Cooperative cancellation handle for an in-flight Run.
#[derive(Clone)]
pub struct RunCancellation {
    pub flag: Arc<tokio::sync::Notify>,
    pub cancelled: Arc<std::sync::atomic::AtomicBool>,
}

impl RunCancellation {
    pub fn new() -> Self {
        Self {
            flag: Arc::new(tokio::sync::Notify::new()),
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.flag.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::SeqCst)
    }
    /// Completes as soon as the Run is cancelled, or immediately if it already
    /// was. Await this in a `select!` alongside other blocking work.
    pub async fn cancelled_signal(&self) {
        let notified = self.flag.notified();
        tokio::pin!(notified);
        // Subscribe before re-checking, so a concurrent `cancel()` cannot slip
        // through the window between the check and the await.
        notified.as_mut().enable();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

impl Default for RunCancellation {
    fn default() -> Self {
        Self::new()
    }
}

/// A file's content before a Run first changed it.
///
/// `previous: None` means the file did not exist, so reverting deletes it.
/// Serialised so the undo ledger can travel with a checkpoint; the in-memory
/// ledger still keeps the originals until a revert has actually succeeded.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct FileSnapshot {
    pub path: std::path::PathBuf,
    pub previous: Option<Vec<u8>>,
}

/// Undo snapshots for recent runs, ordered least-recently-used first.
///
/// A `HashMap` evicted an arbitrary entry (`keys().next()`), which could drop
/// the run the user was about to undo while keeping an ancient one. Keeping
/// the order in a deque makes eviction predictable and lets `release_run` age
/// entries out after the undo window.
pub struct SnapshotLedger {
    entries: std::collections::VecDeque<(RunId, Instant, Vec<FileSnapshot>)>,
    /// Undo window. Production always uses `helpers::SNAPSHOT_TTL`; tests can
    /// shrink it so a simulated pause does not need a huge `Instant` offset.
    ttl: Duration,
}

impl Default for SnapshotLedger {
    fn default() -> Self {
        Self {
            entries: std::collections::VecDeque::new(),
            ttl: helpers::SNAPSHOT_TTL,
        }
    }
}

impl SnapshotLedger {
    #[cfg(test)]
    fn with_ttl(ttl: Duration) -> Self {
        Self {
            ttl,
            ..Self::default()
        }
    }

    /// The entry for `run_id`, creating it if absent and promoting it to the
    /// most-recently-used end.
    ///
    /// Promotion happens *before* ageing out other entries. Dropping stale
    /// entries first removed `run_id`'s history when its previous edit was
    /// older than the TTL, so a run resumed after a pause silently lost its
    /// undo data. A run that is being touched right now is by definition not
    /// stale, so it is exempt from this round of eviction.
    pub(crate) fn entry(&mut self, run_id: RunId) -> &mut Vec<FileSnapshot> {
        let now = Instant::now();
        if let Some(pos) = self.entries.iter().position(|(id, _, _)| *id == run_id) {
            let mut entry = self.entries.remove(pos).expect("position came from iter");
            // Refresh the stamp: a long run must not age its own undo history
            // out of the window while it is still mutating files.
            entry.1 = now;
            self.entries.push_back(entry);
        } else {
            self.entries.push_back((run_id, now, Vec::new()));
        }
        // Age out stale runs other than the one we just promoted/refreshed.
        let ttl = self.ttl;
        self.entries
            .retain(|(id, stamp, _)| *id == run_id || now.duration_since(*stamp) < ttl);
        while self.entries.len() > helpers::MAX_SNAPSHOT_RUNS {
            self.entries.pop_front();
        }
        &mut self.entries.back_mut().expect("an entry was just pushed").2
    }

    /// A copy of the run's snapshots. The ledger keeps the originals until the
    /// revert has actually succeeded.
    pub(crate) fn get(&self, run_id: RunId) -> Option<Vec<FileSnapshot>> {
        self.entries
            .iter()
            .find(|(id, _, _)| *id == run_id)
            .map(|(_, _, files)| files.clone())
    }

    pub(crate) fn remove(&mut self, run_id: RunId) {
        if let Some(pos) = self.entries.iter().position(|(id, _, _)| *id == run_id) {
            self.entries.remove(pos);
        }
    }

    /// Mark a run as just finished, so its undo window starts at completion
    /// rather than at its first mutation.
    pub(crate) fn touch(&mut self, run_id: RunId) {
        let now = Instant::now();
        if let Some(pos) = self.entries.iter().position(|(id, _, _)| *id == run_id) {
            let mut entry = self.entries.remove(pos).expect("position came from iter");
            entry.1 = now;
            self.entries.push_back(entry);
        }
    }

    /// Age out undo history older than the window.
    pub(crate) fn drop_stale(&mut self, now: Instant) {
        let ttl = self.ttl;
        self.entries
            .retain(|(_, stamp, _)| now.duration_since(*stamp) < ttl);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn front_id(&self) -> Option<RunId> {
        self.entries.front().map(|(id, _, _)| *id)
    }
}

impl RunEngine {
    /// Build an engine bound to an existing storage handle. Used by the Tauri
    /// shell, which owns the app-data directory.
    pub fn with_storage(storage: Arc<Storage>, secrets: Arc<mixd_storage::SecretStore>) -> Self {
        let tools = ToolRegistry::new(mixd_tools::egress::EgressPolicy::default());
        Self::with_storage_and_tools(storage, secrets, tools)
    }

    /// Build an engine with a pre-populated Tool Registry (Browser Operator and
    /// MCP host attached by the app shell).
    pub fn with_storage_and_tools(
        storage: Arc<Storage>,
        secrets: Arc<mixd_storage::SecretStore>,
        tools: ToolRegistry,
    ) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let (milestone_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let executor = Arc::new(mixd_tools::execute::ToolExecutor::new(
            storage.clone(),
            secrets,
        ));
        // Keep enough snapshots for the longest run: agent allows 300 steps at
        // every-10 checkpointing (30 snapshots) plus headroom. The trim is per
        // run (`WHERE run_id = ?`), so a smaller keep would evict the early
        // checkpoints a long run would most want to resume from.
        // One ledger shared with the checkpoint store: a snapshot written by
        // the run loop must include the same undo history the engine can
        // restore on resume.
        let snapshots = Arc::new(tokio::sync::Mutex::new(SnapshotLedger::default()));
        let checkpoints = Arc::new(CheckpointStore::with_snapshots(
            CHECKPOINT_KEEP,
            snapshots.clone(),
        ));
        Self {
            storage,
            providers: Arc::new(ProviderRegistry::default()),
            tools: Arc::new(tokio::sync::RwLock::new(tools)),
            executor,
            checkpoints,
            policy: AgentModePolicy::default(),
            events: Arc::new(tx),
            milestones: Arc::new(milestone_tx),
            sequences: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            event_buffer: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            flush_scheduled: Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new())),
            active: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            budget_decisions: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            budget_notifies: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            steering: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            steering_seq: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            steering_notifies: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            restored_checkpoints: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            embeddings: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            snapshots,
            read_fingerprints: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        }
    }

    /// Reinstall the in-memory layers captured in a checkpoint before a resumed
    /// Run is spawned.
    ///
    /// Undo history is restored into the live ledger so a resume can still
    /// revert the files it changed before the interruption. The remaining
    /// layers (verification, stagnation, summary, todos) are kept in
    /// `restored_checkpoints` for the run loop to pick up; they are plain data
    /// because their live owners are created inside `execute`.
    pub async fn restore_checkpoint_state(&self, run_id: RunId, state: CheckpointState) {
        {
            let mut ledger = self.snapshots.lock().await;
            let restored = ledger.entry(run_id);
            restored.clear();
            restored.extend(state.undo_snapshots.iter().cloned());
        }
        helpers::forget_checkpoint_head(run_id).await;
        self.restored_checkpoints.lock().await.insert(run_id, state);
    }

    /// The checkpoint state restored for `run_id`, if any.
    pub async fn restored_checkpoint(&self, run_id: RunId) -> Option<CheckpointState> {
        self.restored_checkpoints.lock().await.get(&run_id).cloned()
    }

    /// Install the embedding source resolved by the app for this run. The app
    /// owns the Keychain, so the core cannot derive one on its own; `None` is
    /// the honest "no embeddings configured" answer and stays cached per run.
    pub async fn set_embedding(&self, run_id: RunId, source: Option<EmbeddingSource>) {
        let mut embeddings = self.embeddings.lock().await;
        match source {
            Some(source) => {
                embeddings.insert(run_id, source);
            }
            None => {
                embeddings.remove(&run_id);
            }
        }
    }

    /// Source for automatic context recall during this run.
    pub async fn embedding_for(&self, run_id: RunId) -> Option<EmbeddingSource> {
        self.embeddings.lock().await.get(&run_id).cloned()
    }
}

/// Head state captured for a run by its last `render_head` call.
///
/// `CheckpointStore` lives in a sibling module, so this is the narrow bridge
/// it uses to include the current goal / checklist in a new checkpoint.
pub(crate) async fn captured_checkpoint_state(run_id: RunId) -> CheckpointState {
    helpers::captured_checkpoint_state(run_id).await
}
fn parse_status(value: &str) -> Option<RunStatus> {
    match value {
        "queued" => Some(RunStatus::Queued),
        "running" => Some(RunStatus::Running),
        "waiting_approval" => Some(RunStatus::WaitingApproval),
        "budget_extension_pending" => Some(RunStatus::BudgetExtensionPending),
        "interrupted" => Some(RunStatus::Interrupted),
        "failed" => Some(RunStatus::Failed),
        "cancelled" => Some(RunStatus::Cancelled),
        "completed" => Some(RunStatus::Completed),
        _ => None,
    }
}

/// Map a `runs` row (`id`, `conversation_id`, `data`) onto the public
/// [`RunView`] shape. Rows with an unparseable id are skipped by the caller.
///
/// Corrupt JSON is an error (and the row is skipped); individual missing or
/// unparseable fields fall back to defaults with a warning so one bad field
/// does not hide the whole run, but the corruption stays visible in logs.
fn run_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Option<RunView> {
    use sqlx::Row;
    let id = uuid::Uuid::parse_str(&row.try_get::<String, _>("id").ok()?).ok()?;
    let conversation_id = row
        .try_get::<String, _>("conversation_id")
        .ok()
        .and_then(|s| uuid::Uuid::parse_str(&s).ok())?;
    let data: serde_json::Value = match serde_json::from_str(
        &row.try_get::<String, _>("data").ok()?,
    ) {
        Ok(v) => v,
        Err(err) => {
            tracing::error!(?err, run_id = %id, "run_view_from_row: corrupt JSON blob, skipping row");
            return None;
        }
    };
    let status_raw = data.get("status").and_then(|v| v.as_str());
    let status = status_raw.and_then(parse_status).unwrap_or_else(|| {
        if status_raw.is_some() {
            tracing::warn!(run_id = %id, status = status_raw, "unknown run status; showing queued");
        }
        RunStatus::Queued
    });
    let mode = data.get("mode").and_then(|v| v.as_str());
    if mode.is_none() {
        tracing::warn!(run_id = %id, "run row has no mode; showing chat");
    }
    if data.get("modelId").and_then(|v| v.as_str()).is_none() {
        tracing::debug!(run_id = %id, "run row has no modelId; showing empty");
    }
    Some(RunView {
        id,
        conversation_id,
        mode: mode.unwrap_or("chat").to_string(),
        status,
        model_id: data
            .get("modelId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        step_count: data.get("stepCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        tool_call_count: data
            .get("toolCallCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32,
        // Filled by `list_runs` from the persisted events: the count lives in
        // one row per failed tool result, not in the run's data blob.
        failed_tool_count: 0,
        started_at: data
            .get("startedAt")
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.with_timezone(&chrono::Utc))
            .unwrap_or_else(chrono::Utc::now),
        updated_at: data
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.with_timezone(&chrono::Utc))
            .unwrap_or_else(chrono::Utc::now),
        summary: data
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        budget: data.get("budget").cloned().unwrap_or_default(),
        // Written by `finish_run`; older rows simply have no usage summary.
        usage: data
            .get("usage")
            .and_then(|value| serde_json::from_value::<RunUsage>(value.clone()).ok()),
        error: data
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        // Filled by `list_runs` from the event log; a single Run snapshot has
        // no reason to count the whole log.
        replay_truncated: false,
    })
}

/// Registry of currently configured LLM providers.
#[derive(Default)]
pub struct ProviderRegistry {
    pub inner: tokio::sync::RwLock<HashMap<String, Arc<dyn Provider>>>,
}

impl ProviderRegistry {
    pub async fn register(&self, key: String, provider: Arc<dyn Provider>) {
        self.inner.write().await.insert(key, provider);
    }

    pub async fn unregister(&self, key: &str) {
        self.inner.write().await.remove(key);
    }

    pub async fn get(&self, key: &str) -> Option<Arc<dyn Provider>> {
        self.inner.read().await.get(key).cloned()
    }

    pub async fn list(&self) -> Vec<ProviderHandle> {
        let guard = self.inner.read().await;
        let mut out: Vec<ProviderHandle> = guard
            .iter()
            .map(|(id, p)| ProviderHandle {
                id: id.clone(),
                label: p.label().to_string(),
                capabilities: p.capabilities(),
            })
            .collect();
        out.sort_by(|a, b| a.label.cmp(&b.label));
        out
    }
}

#[derive(Debug, Clone)]
pub struct ProviderHandle {
    pub id: String,
    pub label: String,
    pub capabilities: mixd_providers::ProviderCapabilities,
}

/// How many times the agent may be sent back to verify an unconfirmed
/// destructive call before the run concludes anyway.
const MAX_UNVERIFIED_REPAIR_TURNS: u32 = 2;

/// Live-event broadcast buffer: enough for a bursty streamed turn without
/// prospectively allocating for a whole run. Receivers that cannot keep up see
/// `Lagged`, never a block of the engine.
const BROADCAST_CAPACITY: usize = 4096;

/// Checkpoint snapshots kept per run: agent allows 300 steps at every-10
/// checkpointing (30 snapshots) plus headroom. The trim is per run
/// (`WHERE run_id = ?`), so a smaller keep would evict the early checkpoints
/// a long run would most want to resume from.
const CHECKPOINT_KEEP: usize = 32;

/// Characters of the user's message kept as the run's goal head block.
const GOAL_PREVIEW_CHARS: usize = 200;

/// Summariser turn: low temperature for fidelity, capped well below a full
/// turn so compression never eats the budget it is trying to save.
const SUMMARIZER_TEMPERATURE: f32 = 0.2;
const SUMMARIZER_MAX_TOKENS: u32 = 1200;

/// Budget-extension answer delivery: `resolve_budget` wakes the waiter via
/// `budget_notify` immediately; the DB row is only a fallback for answers
/// written before a restart, so it is polled on this slow cadence instead of
/// the old 250 ms busy loop.
const BUDGET_DB_POLL_INTERVAL: Duration = Duration::from_secs(5);

/// Event kinds that carry a single token of streamed output. Buffered rather
/// than written one row at a time — see [`RunEngine::emit`].
const STREAM_KINDS: &[&str] = &["text", "reasoning"];

/// How long a buffered token event may wait before it is written anyway, so a
/// Run that stops emitting milestones still becomes durable promptly.
const EVENT_FLUSH_INTERVAL: Duration = Duration::from_millis(250);

/// Flush as soon as the buffer reaches this many events, so a burst of deltas
/// cannot grow it without bound while the timer is still pending.
const EVENT_FLUSH_BATCH: usize = 64;

/// Did the insert fail on `run_events.UNIQUE(run_id, sequence)`?
fn is_unique_violation(err: &anyhow::Error) -> bool {
    err.downcast_ref::<sqlx::Error>()
        .and_then(|e| e.as_database_error())
        .map(|e| e.message().contains("UNIQUE constraint failed"))
        .unwrap_or(false)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct HistoryMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// Must survive persistence. Without it, reloading a conversation produced
    /// `tool` messages whose originating assistant turn had no `tool_calls`,
    /// which every provider rejects.
    #[serde(default)]
    pub tool_calls: Vec<AssistantToolCall>,
    /// Whether this `tool` message reported a failure. Adapters translate it
    /// into their own error channel, so losing it on reload changes the model's
    /// view of what went wrong.
    #[serde(default)]
    pub is_error: bool,
    /// Raw Responses items for an assistant turn (encrypted reasoning plus the
    /// function calls it requested). Only the ChatGPT/Codex transport reads
    /// them, and they are persisted so a resumed conversation can replay the
    /// same items instead of reconstructing a tool turn without its reasoning.
    /// Empty for every other provider and for rows written before this field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub native: Vec<serde_json::Value>,
}

/// The model actually serving the current turn.
///
/// `RunRequest` keeps the model chosen at dispatch: it is the audit record of
/// what the caller asked for. Step routing and Auto fallback change which
/// model answers a turn, and those changes belong here so the request (and the
/// `model_selected` event derived from it) stays an honest record of dispatch.
#[derive(Debug, Clone)]
pub(super) struct ServingModel {
    pub model_id: String,
    pub provider_id: String,
    pub context_window: u32,
    pub keep_alive: Option<String>,
}

impl ServingModel {
    pub(super) fn from_request(request: &RunRequest) -> Self {
        Self {
            model_id: request.model_id.clone(),
            provider_id: request.provider_id.clone(),
            context_window: request.context_window,
            keep_alive: request.keep_alive.clone(),
        }
    }

    /// The wire name, with any `<provider_id>:` prefix stripped.
    pub(super) fn wire_model(&self) -> &str {
        wire_model_for(&self.model_id, &self.provider_id)
    }
}

#[derive(Debug)]
pub struct RunRequest {
    pub run_id: RunId,
    pub conversation_id: uuid::Uuid,
    pub workspace_id: uuid::Uuid,
    /// Absolute folder this run is scoped to (project root). `None` keeps the
    /// legacy behaviour of resolving against the process working directory.
    pub root_path: Option<String>,
    /// Extra read-only folders the tools may read from (Codex `--add-dir`
    /// parity for monorepos).
    pub additional_paths: Vec<String>,
    pub mode: Mode,
    pub model_id: String,
    pub provider_id: String,
    pub system: Option<String>,
    /// The project's own check (`pnpm rust:test`, `cargo test`, …).
    ///
    /// When set, a Run that changed files may not conclude until that command
    /// has been run *successfully* — the second half of "did you verify this?",
    /// which reading the file back cannot answer. `None` disables the gate.
    pub verify_command: Option<String>,
    /// A formatter or lint command the project wants applied around edits.
    ///
    /// Reported to the model as part of the verification hint instead of being
    /// executed behind its back: a hidden process rewriting files mid-run makes
    /// the transcript disagree with the disk, and it would need its own
    /// approval semantics on top of the tool gate.
    pub format_command: Option<String>,
    /// The selected model's context window, or `0` when unknown.
    ///
    /// Drives context compression, which used to be a fixed character count and
    /// therefore both late for a small local model and wasteful for a large one.
    pub context_window: u32,
    pub temperature: Option<f32>,
    pub reasoning: Option<ReasoningControl>,
    pub max_tokens: Option<u32>,
    /// How long a local runtime should keep the model resident after this
    /// request. Only the native Ollama transport sends it; a cloud provider
    /// ignores it. `None` leaves the runtime's own default in force.
    pub keep_alive: Option<String>,
    /// A throwaway turn: Memory / Knowledge are not injected, and the app layer
    /// purges the transcript afterwards (Docker edition's "temporary mode").
    ///
    /// The Engine only honours the half it owns — suppressing retrieval — so a
    /// caller that never purges still gets a run with no memory influence.
    pub temporary: bool,
    /// Shared across the run's turns, so `run_turn` never deep-copies the spec.
    pub tools: Arc<Vec<ToolSpec>>,
    pub history: Vec<HistoryMessage>,
    pub user_message: String,
    pub resume_from: Option<CheckpointSnapshot>,
    /// Pre-resolved Auto fallbacks, in order. The app resolves these before
    /// the Run starts (the engine has no model catalogue); the engine switches
    /// only when a provider fails before emitting any content.
    pub auto_fallbacks: Vec<AutoFallback>,
    /// Pre-resolved cost-tier models for step routing (B9). The app classifies
    /// the Auto candidates into [`crate::routing::StepTier`]s at dispatch; the
    /// engine picks one tier per turn from the mode, the verification state
    /// and live budget pressure. Empty for fixed-model runs, which keep their
    /// model (the routing decision is still emitted for observability).
    pub step_models: Vec<crate::routing::TierModel>,
    /// Monthly spend vs the configured cap at dispatch, in `[0, 1+]`. Static
    /// for the Run (a run is short next to a month); the token ceiling is
    /// tracked live from [`Budget`]. `0.0` means no cap configured.
    pub monthly_pressure: f32,
}

/// One candidate the engine may switch to after a pre-content provider failure.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AutoFallback {
    pub model_id: String,
    pub provider_id: String,
    pub context_window: u32,
    pub keep_alive: Option<String>,
}

/// Audit record of a fallback that actually happened.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AutoFallbackAttempt {
    pub from_model_id: String,
    pub from_provider_id: String,
    pub to_model_id: String,
    pub to_provider_id: String,
    pub failure_kind: ProviderErrorKind,
}

impl RunRequest {
    /// The model name as the Provider API expects it. See
    /// [`wire_model_for`].
    pub fn wire_model(&self) -> &str {
        wire_model_for(&self.model_id, &self.provider_id)
    }
}

/// Strip a stored `<provider_id>:<model>` id down to the bare `<model>`.
///
/// `model_id` is stored — and handed to the Engine — as `<provider_id>:<model>`,
/// because the same short model name (`gpt-4o`) can exist under two different
/// providers. That prefix is an internal identity, not part of the model name:
/// OpenAI, Anthropic and Gemini all forward the string verbatim, so sending it
/// unchanged makes every request fail with "model not found".
///
/// Only an *exact* `<provider_id>:` prefix is removed, and only when what
/// follows it starts at a `:`. A bare id (`gpt-4o`), an id whose provider no
/// longer matches, and a local-runtime tag that contains its own colon
/// (`llama3.1:8b`) all pass through untouched.
pub fn wire_model_for<'a>(model_id: &'a str, provider_id: &str) -> &'a str {
    if provider_id.is_empty() {
        return model_id;
    }
    match model_id.strip_prefix(provider_id) {
        Some(rest) => rest.strip_prefix(':').unwrap_or(model_id),
        None => model_id,
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CheckpointSnapshot {
    pub step_index: u32,
    /// Tool calls completed before this checkpoint, so a resumed Run continues
    /// its budget instead of starting the allowance over.
    #[serde(default)]
    pub tool_calls: u32,
    pub messages: Vec<HistoryMessage>,
}

/// Everything the run loop keeps in memory besides the transcript.
///
/// `CheckpointSnapshot` deliberately stays a three-field struct: existing
/// callers and persisted checkpoints construct it that way. The rest of the
/// run state travels as this companion record, written under `"state"` in the
/// same checkpoint JSON row. Every field is `Default`-able and the container
/// itself is `#[serde(default)]`, so a checkpoint written before this record
/// existed still loads cleanly.
///
/// The shapes below are intentionally plain data (strings and vectors) rather
/// than the engine's live types: the live types either own private state in
/// sibling modules or are not serialisable, and a persisted record must never
/// depend on their internals.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct CheckpointState {
    /// Strict-verification ledger: which effects still need a confirming read
    /// and which changed files still need the project's own check.
    pub verification: VerificationCheckpoint,
    /// The run's todo checklist, in stable id order.
    pub todos: Vec<TodoCheckpoint>,
    /// Recent stagnation signals and the resources already read.
    pub stagnation: StagnationCheckpoint,
    /// Pre-edit file contents, so Undo still works after a resume.
    pub undo_snapshots: Vec<FileSnapshot>,
    /// Generation parameters chosen for the original run.
    pub generation: GenerationCheckpoint,
    /// Pre-resolved Auto candidates, in fallback order.
    pub auto_fallbacks: Vec<AutoFallback>,
    /// Routing / summarisation configuration and the tiered summary itself.
    pub tier: TierCheckpoint,
    /// Per-run counters that must not restart at zero on resume.
    pub counters: CounterCheckpoint,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct VerificationCheckpoint {
    /// Effect key → reason it needs verification.
    pub outstanding: std::collections::BTreeMap<String, String>,
    /// Keys already confirmed by a read.
    pub confirmed: Vec<String>,
    /// Workspace root used to normalise path keys.
    pub root: Option<String>,
    pub last_reason: Option<String>,
    pub verify_command: Option<String>,
    /// Changed paths still waiting for `verify_command`.
    pub unverified: Vec<String>,
    /// Provenance of the command that last cleared the check gate.
    pub verified_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TodoCheckpoint {
    pub id: usize,
    pub content: String,
    /// One of `pending`, `in_progress`, `completed`. Kept as a string so the
    /// record stays independent of the tools crate's enum.
    pub status: String,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct StagnationCheckpoint {
    /// Signals as their snake_case names, oldest first.
    pub window: Vec<String>,
    pub seen_reads: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct GenerationCheckpoint {
    pub temperature: Option<f32>,
    pub reasoning: Option<ReasoningControl>,
    pub max_tokens: Option<u32>,
    pub keep_alive: Option<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct TierCheckpoint {
    pub step_models: Vec<TierModelCheckpoint>,
    pub monthly_pressure: f32,
    /// The active / archived context summary.
    pub summary: crate::context::TieredSummary,
    /// Goal, plan, pending work and facts kept verbatim in the head block.
    pub task_state: crate::context::TaskState,
    /// Policy switches captured at checkpoint time, when the caller had them.
    pub context_tiered_summary: Option<bool>,
    pub checkpoint_every_steps: Option<u32>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TierModelCheckpoint {
    pub tier: String,
    pub model_id: String,
    pub provider_id: String,
    pub context_window: u32,
    pub keep_alive: Option<String>,
    #[serde(default = "default_task_quality")]
    pub task_quality: [f64; 7],
    #[serde(default = "default_half")]
    pub reliability: f64,
    #[serde(default)]
    pub speed: f64,
    #[serde(default)]
    pub cost: f64,
    #[serde(default)]
    pub is_local: bool,
}

fn default_task_quality() -> [f64; 7] {
    [0.5; 7]
}

fn default_half() -> f64 {
    0.5
}

impl TierModelCheckpoint {
    pub fn new(model: &crate::routing::TierModel) -> Self {
        Self {
            tier: model.tier.as_str().to_string(),
            model_id: model.model_id.clone(),
            provider_id: model.provider_id.clone(),
            context_window: model.context_window,
            keep_alive: model.keep_alive.clone(),
            task_quality: model.task_quality,
            reliability: model.reliability,
            speed: model.speed,
            cost: model.cost,
            is_local: model.is_local,
        }
    }

    /// Unknown tier names fall back to the base tier rather than discarding the
    /// whole routing table when a checkpoint predates a tier rename.
    pub fn into_tier_model(self) -> crate::routing::TierModel {
        let tier = match self.tier.as_str() {
            "cheap" => crate::routing::StepTier::Cheap,
            "local" => crate::routing::StepTier::Local,
            _ => crate::routing::StepTier::Strong,
        };
        crate::routing::TierModel {
            tier,
            model_id: self.model_id,
            provider_id: self.provider_id,
            context_window: self.context_window,
            keep_alive: self.keep_alive,
            task_quality: self.task_quality,
            reliability: self.reliability,
            speed: self.speed,
            cost: self.cost,
            is_local: self.is_local,
        }
    }
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct CounterCheckpoint {
    pub pending_provider_errors: u32,
    pub unverified_repair_turns: u32,
    pub auto_verified: bool,
    pub plan_approved: bool,
    /// Consecutive summariser failures, used by the context fallback.
    pub summary_failures: u32,
}

/// Apply a restored checkpoint state to the request the resume spawns.
///
/// Request-level settings (generation parameters, Auto candidates, tier
/// routing) are part of the dispatch record; restoring them here means the
/// first resumed turn sees exactly the settings the original run used. The
/// in-memory-only layers (verification, stagnation, summary, undo) are handed
/// to the engine separately by `resume_run`.
pub fn apply_checkpoint_state_to_request(request: &mut RunRequest, state: &CheckpointState) {
    request.temperature = state.generation.temperature;
    request.reasoning = state.generation.reasoning;
    request.max_tokens = state.generation.max_tokens;
    if state.generation.keep_alive.is_some() {
        request.keep_alive = state.generation.keep_alive.clone();
    }
    if !state.auto_fallbacks.is_empty() {
        request.auto_fallbacks = state.auto_fallbacks.clone();
    }
    if !state.tier.step_models.is_empty() {
        request.step_models = state
            .tier
            .step_models
            .iter()
            .cloned()
            .map(TierModelCheckpoint::into_tier_model)
            .collect();
    }
    if state.tier.monthly_pressure > 0.0 {
        request.monthly_pressure = state.tier.monthly_pressure;
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct RunOutcome {
    pub status: RunStatus,
    pub text: String,
    pub reasoning: String,
    pub tool_calls: Vec<RunToolCall>,
    /// The final turn's usage, kept for callers that report a per-turn figure.
    pub usage: Option<Usage>,
    /// Cumulative usage for the whole Run, persisted on the `runs` row.
    #[serde(default)]
    pub totals: RunUsage,
    pub finish_reason: Option<String>,
    pub steps: u32,
    /// Per-turn measurements, in execution order. The app persists these after
    /// the Run so an Auto failure is learned at the granularity it happened
    /// (a Run can mix successful and failed turns).
    #[serde(default)]
    pub turn_performances: Vec<TurnPerformance>,
    /// Auto fallbacks that actually served a retry. Empty for a fixed model
    /// and for Auto runs that never needed one.
    #[serde(default)]
    pub auto_fallbacks: Vec<AutoFallbackAttempt>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RunToolCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
    pub approval_id: Option<String>,
}

#[cfg(test)]
mod wire_model_tests {
    use super::wire_model_for as wire_model;

    #[test]
    fn drops_the_provider_prefix_a_discovered_model_id_carries() {
        assert_eq!(wire_model("p1:gpt-4o", "p1"), "gpt-4o");
        assert_eq!(
            wire_model(
                "4f234c67-eeee-4457-8140:deepseek-ai/deepseek-v4.1",
                "4f234c67-eeee-4457-8140"
            ),
            "deepseek-ai/deepseek-v4.1"
        );
    }

    /// A local-runtime tag carries its own colon, and providers key on the tag.
    /// Splitting off anything but the exact `<provider_id>:` prefix keeps it
    /// whole.
    #[test]
    fn keeps_a_model_name_that_contains_its_own_colon() {
        assert_eq!(wire_model("p1:llama3.1:8b", "p1"), "llama3.1:8b");
        assert_eq!(
            wire_model("p1:qwen2.5-coder:0.5b-instruct-q4_K_M", "p1"),
            "qwen2.5-coder:0.5b-instruct-q4_K_M"
        );
    }

    #[test]
    fn passes_through_an_id_that_carries_no_prefix() {
        assert_eq!(wire_model("gpt-4o", "p1"), "gpt-4o");
        assert_eq!(wire_model("llama3.1:8b", "p1"), "llama3.1:8b");
    }

    /// The prefix has to match in full. A provider id that is only a prefix of
    /// the model id (`a` against `abc:model`) must not be cut at all, or the
    /// adapter would be handed `bc:model`.
    #[test]
    fn does_not_cut_a_partial_provider_id_match() {
        assert_eq!(wire_model("abc:model", "a"), "abc:model");
        assert_eq!(wire_model("ab:model", "abc"), "ab:model");
    }

    /// A blank provider id used to be handed straight through by the resume
    /// path (`unwrap_or_default()`); it must not strip a leading colon.
    #[test]
    fn is_a_no_op_without_a_provider_id() {
        assert_eq!(wire_model(":leading", ""), ":leading");
        assert_eq!(wire_model("gpt-4o", ""), "gpt-4o");
    }
}

#[cfg(test)]
mod execute_tests {
    use super::*;

    struct MockProvider {
        id: mixd_providers::ProviderId,
    }

    #[async_trait::async_trait]
    impl mixd_providers::Provider for MockProvider {
        fn id(&self) -> &mixd_providers::ProviderId {
            &self.id
        }
        fn label(&self) -> &str {
            "mock"
        }
        fn capabilities(&self) -> mixd_providers::ProviderCapabilities {
            mixd_providers::ProviderCapabilities {
                vision: false,
                tool_calling: true,
                reasoning: false,
                streaming: true,
            }
        }
        async fn stream(&self, _req: ProviderRequest) -> anyhow::Result<mixd_providers::StreamBox> {
            let events = vec![
                StreamEvent::TextDelta("hello".to_string()),
                StreamEvent::Finished {
                    finish_reason: "stop".to_string(),
                    usage: None,
                },
            ];
            Ok(Box::pin(futures_util::stream::iter(events)))
        }
    }

    #[tokio::test]
    async fn compression_prefers_the_cheapest_configured_tier() {
        let dir = std::env::temp_dir().join(format!("mixd-summary-test-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(Storage::open(&dir).await.expect("open storage"));
        let secrets = Arc::new(mixd_storage::SecretStore::new());
        let engine = RunEngine::with_storage(storage, secrets);
        let current = Arc::new(MockProvider {
            id: "mock".to_string(),
        }) as Arc<dyn mixd_providers::Provider>;
        engine
            .providers
            .register(
                "cheap-p".to_string(),
                Arc::new(MockProvider {
                    id: "cheap-p".to_string(),
                }),
            )
            .await;

        let mut request = RunRequest {
            run_id: RunId::new_v4(),
            conversation_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            root_path: None,
            additional_paths: Vec::new(),
            mode: Mode::Thinking,
            model_id: "strong-model".to_string(),
            provider_id: "mock".to_string(),
            system: None,
            verify_command: None,
            format_command: None,
            context_window: 0,
            temperature: None,
            reasoning: None,
            max_tokens: None,
            keep_alive: None,
            temporary: true,
            tools: Arc::new(Vec::new()),
            history: Vec::new(),
            user_message: "x".to_string(),
            resume_from: None,
            auto_fallbacks: Vec::new(),
            step_models: vec![crate::routing::TierModel {
                tier: crate::routing::StepTier::Cheap,
                model_id: "cheap-model".to_string(),
                provider_id: "cheap-p".to_string(),
                context_window: 4096,
                keep_alive: None,
                ..Default::default()
            }],
            monthly_pressure: 0.0,
        };
        let mut serving = ServingModel::from_request(&request);

        let (provider, model) = engine.summary_provider(&request, &serving, &current).await;
        assert_eq!(provider.id(), "cheap-p");
        assert_eq!(model, "cheap-model");

        // With no tier model configured the compression falls back to the
        // model actually serving this turn, not the dispatch-time one.
        request.step_models.clear();
        serving.model_id = "switched-model".to_string();
        serving.provider_id = "mock".to_string();
        let (provider, model) = engine.summary_provider(&request, &serving, &current).await;
        assert_eq!(provider.id(), "mock");
        assert_eq!(model, "switched-model");
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    /// The execute loop completes against a stub provider with no tools.
    #[tokio::test]
    async fn execute_with_mock_provider() {
        let dir = std::env::temp_dir().join(format!("mixd-engine-test-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(Storage::open(&dir).await.expect("open storage"));
        let secrets = Arc::new(mixd_storage::SecretStore::new());
        let engine = Arc::new(RunEngine::with_storage(storage, secrets));
        engine
            .providers
            .register(
                "mock".to_string(),
                Arc::new(MockProvider {
                    id: "mock".to_string(),
                }),
            )
            .await;
        let request = RunRequest {
            run_id: RunId::new_v4(),
            conversation_id: uuid::Uuid::new_v4(),
            workspace_id: uuid::Uuid::new_v4(),
            root_path: None,
            additional_paths: Vec::new(),
            mode: Mode::Chat,
            model_id: "mock:model".to_string(),
            provider_id: "mock".to_string(),
            system: None,
            verify_command: None,
            format_command: None,
            context_window: 0,
            temperature: None,
            reasoning: None,
            max_tokens: None,
            keep_alive: None,
            temporary: true,
            tools: Arc::new(Vec::new()),
            history: Vec::new(),
            user_message: "hi".to_string(),
            resume_from: None,
            auto_fallbacks: Vec::new(),
            step_models: Vec::new(),
            monthly_pressure: 0.0,
        };
        let outcome = engine.execute(request).await.expect("execute");
        assert_eq!(outcome.status, RunStatus::Completed);
        assert_eq!(outcome.text, "hello");
        assert_eq!(outcome.steps, 1);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    /// An extension is persisted from the engine's `Budget`, never from a
    /// caller-supplied JSON blob.
    #[tokio::test]
    async fn an_extended_budget_is_persisted_from_the_engine() {
        let dir = std::env::temp_dir().join(format!("mixd-budget-test-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(Storage::open(&dir).await.expect("open storage"));
        let secrets = Arc::new(mixd_storage::SecretStore::new());
        let engine = Arc::new(RunEngine::with_storage(storage.clone(), secrets));
        let conversation_id = uuid::Uuid::new_v4();
        sqlx::query("INSERT INTO conversations (id, owner_id, data) VALUES (?, ?, '{}')")
            .bind(conversation_id.to_string())
            .bind(mixd_storage::records::SINGLE_USER_ID)
            .execute(storage.pool())
            .await
            .expect("insert conversation");
        let run_id = RunId::new_v4();
        sqlx::query(
            "INSERT INTO runs (id, owner_id, conversation_id, request_key, data) \
             VALUES (?, ?, ?, ?, '{}')",
        )
        .bind(run_id.to_string())
        .bind(mixd_storage::records::SINGLE_USER_ID)
        .bind(conversation_id.to_string())
        .bind(uuid::Uuid::new_v4().to_string())
        .execute(storage.pool())
        .await
        .expect("insert run");

        let mut budget = Budget::for_mode(Mode::Agent);
        assert!(budget.extend());
        engine.persist_budget(run_id, &budget).await;

        let (raw,): (String,) = sqlx::query_as("SELECT data FROM runs WHERE id = ?")
            .bind(run_id.to_string())
            .fetch_one(storage.pool())
            .await
            .expect("read run");
        let data: serde_json::Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(data["budget"], budget.to_json());
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}

#[cfg(test)]
mod tier_checkpoint_compat_tests {
    use super::TierModelCheckpoint;

    /// A v9 checkpoint wrote `step_models` entries with only the identity
    /// fields. Every newer field carries `#[serde(default)]`, so that JSON
    /// must still load instead of failing the whole resume.
    #[test]
    fn a_v9_tier_model_without_the_new_fields_still_loads() {
        let raw = serde_json::json!({
            "tier": "cheap",
            "model_id": "p1:cheap",
            "provider_id": "p1",
            "context_window": 8000,
        });
        let parsed: TierModelCheckpoint = serde_json::from_value(raw).expect("v9 entry must load");
        assert_eq!(parsed.task_quality, [0.5; 7]);
        assert_eq!(parsed.reliability, 0.5);
        assert_eq!(parsed.speed, 0.0);
        assert_eq!(parsed.cost, 0.0);
        assert!(!parsed.is_local);
        assert!(parsed.keep_alive.is_none());
        let restored = parsed.into_tier_model();
        assert_eq!(restored.tier, crate::routing::StepTier::Cheap);
        assert_eq!(restored.model_id, "p1:cheap");
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[test]
    fn an_lru_ledger_evicts_the_least_recently_used_run() {
        let mut ledger = SnapshotLedger::default();
        let ids: Vec<RunId> = (0..helpers::MAX_SNAPSHOT_RUNS + 2)
            .map(|_| RunId::new_v4())
            .collect();
        for id in &ids {
            ledger.entry(*id);
        }
        assert_eq!(ledger.len(), helpers::MAX_SNAPSHOT_RUNS);
        assert_eq!(
            ledger.front_id(),
            Some(ids[2]),
            "the two oldest were evicted"
        );

        // Touching the oldest promotes it; the next eviction must pick the
        // new oldest, never the run that was just used.
        ledger.entry(ids[2]);
        assert_eq!(ledger.front_id(), Some(ids[3]));
        assert!(ledger.get(ids[2]).is_some());
    }

    #[test]
    fn a_reverted_run_is_removed_and_stale_snapshots_expire() {
        let mut ledger = SnapshotLedger::default();
        let id = RunId::new_v4();
        ledger.entry(id).push(FileSnapshot {
            path: std::path::PathBuf::from("a.rs"),
            previous: Some(b"before".to_vec()),
        });
        assert!(ledger.get(id).is_some());
        ledger.remove(id);
        assert!(ledger.get(id).is_none());

        let stale = RunId::new_v4();
        ledger.entry(stale);
        // Windows `Instant`s cannot go before boot, so anchor the simulated
        // pause in the future instead of subtracting from `Instant::now()`.
        let now = Instant::now() + helpers::SNAPSHOT_TTL + Duration::from_secs(2);
        ledger.entries.back_mut().unwrap().1 = now - helpers::SNAPSHOT_TTL - Duration::from_secs(1);
        ledger.drop_stale(now);
        assert_eq!(ledger.len(), 0, "snapshots past the undo window must go");
    }

    #[test]
    fn re_editing_a_run_after_the_ttl_keeps_its_undo_history() {
        // A short injected window keeps the simulated pause small.
        let mut ledger = SnapshotLedger::with_ttl(Duration::from_secs(1));
        let id = RunId::new_v4();
        ledger.entry(id).push(FileSnapshot {
            path: std::path::PathBuf::from("a.rs"),
            previous: Some(b"before".to_vec()),
        });
        // `entry()` compares stamps against its own `Instant::now()`, so the
        // stamp must really be in the past: anchoring it in the future makes
        // `duration_since` saturate to zero and hides the regression.
        // `checked_sub` avoids underflow on Windows, where Instants cannot
        // precede boot; in that rare case an empty window makes the stamp stale.
        let now = Instant::now();
        let (stamp, ttl) = match now.checked_sub(Duration::from_millis(1_500)) {
            Some(stale) => (stale, Duration::from_secs(1)),
            None => (now, Duration::ZERO),
        };
        ledger.ttl = ttl;
        ledger.entries.back_mut().unwrap().1 = stamp;

        // Prove the stamp really is outside the window: the old "drop stale
        // first" order would evict this run before it could refresh the stamp.
        let mut control = SnapshotLedger::with_ttl(ttl);
        control.entries.push_back((id, stamp, Vec::new()));
        control.drop_stale(Instant::now());
        assert!(
            control.get(id).is_none(),
            "the seeded stamp must be stale under the injected window"
        );

        // `entry` used to call `drop_stale` first, which removed this run's only
        // snapshot before it had a chance to refresh the stamp.
        ledger.entry(id).push(FileSnapshot {
            path: std::path::PathBuf::from("b.rs"),
            previous: Some(b"before b".to_vec()),
        });
        let files = ledger
            .get(id)
            .expect("undo history must survive a long pause");
        assert_eq!(files.len(), 2, "both edits must still be revertible");
        assert!(files.iter().any(|f| f.path.ends_with("a.rs")));
        assert!(files.iter().any(|f| f.path.ends_with("b.rs")));
    }
}

#[cfg(test)]
mod concurrency_tests {
    use super::helpers::can_run_concurrently;

    #[test]
    fn local_reads_are_parallelised() {
        for args in [
            serde_json::json!({ "action": "read", "path": "a.rs" }),
            serde_json::json!({ "action": "list", "path": "." }),
        ] {
            assert!(can_run_concurrently("files", &args));
        }
        assert!(can_run_concurrently("grep", &serde_json::json!({})));
        assert!(can_run_concurrently("glob", &serde_json::json!({})));
        assert!(can_run_concurrently("symbols", &serde_json::json!({})));
        assert!(can_run_concurrently(
            "git",
            &serde_json::json!({ "action": "diff" })
        ));
        assert!(can_run_concurrently(
            "knowledge",
            &serde_json::json!({ "action": "search" })
        ));
    }

    #[test]
    fn writes_and_network_calls_stay_serial() {
        assert!(!can_run_concurrently(
            "files",
            &serde_json::json!({ "action": "write", "path": "a.rs" })
        ));
        assert!(!can_run_concurrently("edit", &serde_json::json!({})));
        assert!(!can_run_concurrently("terminal", &serde_json::json!({})));
        assert!(!can_run_concurrently("web_fetch", &serde_json::json!({})));
        assert!(!can_run_concurrently(
            "workspace_check",
            &serde_json::json!({})
        ));
    }
}
