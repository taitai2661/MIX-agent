//! Live progress projection for active and recently-finished agent Runs.
//!
//! The Run Engine already publishes a rich milestone stream (`status`,
//! `tool_*`, `approval_*`, `question_*`, `todo_list`, `usage`, …) but every
//! consumer — the WebView transcript, the tray, OS notifications — used to
//! reduce those events on its own. This module is the single, Tauri-free
//! reducer behind the tray icon, the tray menu, the tray popover panel and the
//! desktop notifications.
//!
//! It deliberately keeps only what a "what is the agent doing right now?"
//! surface needs. Token deltas are folded into a small summary tail instead of
//! triggering a repaint for every chunk: [`AgentStatusReducer::apply`] returns
//! `false` for stream events that did not change the coarse phase, so the app
//! layer can skip tray rebuilds and IPC broadcasts while text streams in.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::runs::events::RunEvent;

/// How long a finished / failed / cancelled Run stays in the "recent" list.
pub const RECENT_TTL_SECS: i64 = 5 * 60;
const SUMMARY_MAX_CHARS: usize = 240;
const LAST_TEXT_MAX_CHARS: usize = 800;
const MAX_RECENT: usize = 8;

/// Coarse lifecycle phase shown in the tray and the panel.
///
/// `waiting_question` exists separately from `waiting_approval` even though
/// the database stores both as `waiting_approval`: the user-facing surface has
/// to say *what* the Run is waiting for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentPhase {
    #[default]
    Queued,
    Thinking,
    Generating,
    RunningTool,
    WaitingApproval,
    WaitingQuestion,
    BudgetExtensionPending,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

impl AgentPhase {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }

    pub fn needs_attention(self) -> bool {
        matches!(
            self,
            Self::WaitingApproval | Self::WaitingQuestion | Self::BudgetExtensionPending
        )
    }

    pub fn is_active(self) -> bool {
        !self.is_terminal()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct RiskReasonInfo {
    pub code: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct RiskInfo {
    /// `safe` | `elevated` | `dangerous`
    pub level: String,
    #[serde(default)]
    pub reasons: Vec<RiskReasonInfo>,
}

impl RiskInfo {
    pub fn is_dangerous(&self) -> bool {
        self.level == "dangerous"
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ApprovalPromptInfo {
    pub approval_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    /// Already redacted by the engine before it is published as an event.
    #[serde(default)]
    pub arguments: serde_json::Value,
    pub expires_at: Option<DateTime<Utc>>,
    pub risk: Option<RiskInfo>,
    pub requested_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct QuestionOptionInfo {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct QuestionPromptInfo {
    pub question_id: String,
    pub question: String,
    #[serde(default)]
    pub options: Vec<QuestionOptionInfo>,
    #[serde(default)]
    pub multi_select: bool,
    pub recommended: Option<String>,
    pub timeout_secs: Option<u64>,
    pub asked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TodoItemInfo {
    pub id: String,
    pub content: String,
    /// `pending` | `in_progress` | `completed`
    pub status: String,
}

/// One Run as the tray / panel sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct AgentRunProgress {
    pub run_id: Uuid,
    pub conversation_id: Option<Uuid>,
    pub title: String,
    pub mode: String,
    pub model_id: Option<String>,
    pub phase: AgentPhase,
    pub current_tool: Option<String>,
    pub step_count: u32,
    pub tool_call_count: u32,
    #[serde(default)]
    pub todos: Vec<TodoItemInfo>,
    pub pending_approval: Option<ApprovalPromptInfo>,
    pub pending_question: Option<QuestionPromptInfo>,
    pub budget_reason: Option<String>,
    pub last_error: Option<String>,
    pub summary: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub estimated_cost_usd: Option<f64>,
    pub context_tokens: u64,
    pub context_window: u32,
    /// Tail of the streamed assistant text; used to build `summary` at the
    /// terminal event without re-reading the transcript.
    #[serde(skip)]
    pub last_text: String,
}

impl AgentRunProgress {
    pub fn todo_done(&self) -> u32 {
        self.todos
            .iter()
            .filter(|item| item.status == "completed")
            .count() as u32
    }

    pub fn todo_total(&self) -> u32 {
        self.todos.len() as u32
    }

    pub fn current_todo(&self) -> Option<&TodoItemInfo> {
        self.todos
            .iter()
            .find(|item| item.status == "in_progress")
            .or_else(|| self.todos.iter().find(|item| item.status != "completed"))
    }

    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
    }
}

/// Snapshot sent to the tray renderer, the popover panel and the WebView.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct AgentStatusSnapshot {
    pub generated_at: DateTime<Utc>,
    /// Unfinished Runs, attention-needing first, then most recently active.
    pub runs: Vec<AgentRunProgress>,
    /// Terminal Runs retained for a short while (newest first).
    pub recent: Vec<AgentRunProgress>,
    /// Active Runs that are not blocked on the user.
    pub running_count: usize,
    /// Total Runs blocked on the user (approval + question + budget).
    pub attention_count: usize,
    pub approval_count: usize,
    pub question_count: usize,
    pub budget_count: usize,
    pub recent_count: usize,
}

impl AgentStatusSnapshot {
    pub fn is_idle(&self) -> bool {
        self.runs.is_empty() && self.recent.is_empty()
    }

    /// Whether two snapshots differ in any way a tray icon/tooltip/menu could
    /// show. Used to skip redundant native UI updates.
    pub fn visibly_differs(&self, other: &Self) -> bool {
        self.runs != other.runs || self.recent != other.recent
    }
}

/// Metadata resolved from storage (the event stream carries only `run_id`).
#[derive(Debug, Clone, Default)]
pub struct RunMeta {
    pub conversation_id: Option<Uuid>,
    pub title: String,
    pub mode: String,
    pub model_id: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
    pub step_count: Option<u32>,
    pub tool_call_count: Option<u32>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub estimated_cost_usd: Option<f64>,
    pub context_tokens: Option<u64>,
    pub context_window: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct AgentStatusReducer {
    runs: HashMap<Uuid, AgentRunProgress>,
    recent_ttl: Duration,
}

impl Default for AgentStatusReducer {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentStatusReducer {
    pub fn new() -> Self {
        Self {
            runs: HashMap::new(),
            recent_ttl: Duration::seconds(RECENT_TTL_SECS),
        }
    }

    #[cfg(test)]
    pub fn with_recent_ttl(ttl: Duration) -> Self {
        Self {
            runs: HashMap::new(),
            recent_ttl: ttl,
        }
    }

    pub fn has_run(&self, run_id: Uuid) -> bool {
        self.runs.contains_key(&run_id)
    }

    pub fn needs_meta(&self, run_id: Uuid) -> bool {
        match self.runs.get(&run_id) {
            None => true,
            Some(run) => run.conversation_id.is_none(),
        }
    }

    pub fn run(&self, run_id: Uuid) -> Option<&AgentRunProgress> {
        self.runs.get(&run_id)
    }

    pub fn run_mut(&mut self, run_id: Uuid) -> Option<&mut AgentRunProgress> {
        self.runs.get_mut(&run_id)
    }

    fn entry(&mut self, run_id: Uuid, now: DateTime<Utc>) -> &mut AgentRunProgress {
        self.runs.entry(run_id).or_insert_with(|| AgentRunProgress {
            run_id,
            phase: AgentPhase::Queued,
            started_at: Some(now),
            updated_at: now,
            ..Default::default()
        })
    }

    /// Insert a Run reconstructed from storage (startup or lag resync).
    pub fn seed_run(&mut self, run: AgentRunProgress) {
        self.runs.insert(run.run_id, run);
    }

    /// Remove terminal entries that fell out of the retention window.
    pub fn prune(&mut self, now: DateTime<Utc>) -> bool {
        let ttl = self.recent_ttl;
        let before = self.runs.len();
        self.runs.retain(|_, run| {
            if !run.phase.is_terminal() {
                return true;
            }
            let finished = run.finished_at.unwrap_or(run.updated_at);
            now.signed_duration_since(finished) <= ttl
        });
        // Also cap the number of retained terminal entries.
        let mut terminal: Vec<(Uuid, DateTime<Utc>)> = self
            .runs
            .values()
            .filter(|run| run.phase.is_terminal())
            .map(|run| (run.run_id, run.finished_at.unwrap_or(run.updated_at)))
            .collect();
        if terminal.len() > MAX_RECENT {
            terminal.sort_by_key(|(_, finished)| std::cmp::Reverse(*finished));
            for (id, _) in terminal.into_iter().skip(MAX_RECENT) {
                self.runs.remove(&id);
            }
        }
        self.runs.len() != before
    }

    /// Apply metadata resolved from storage.
    pub fn apply_meta(&mut self, run_id: Uuid, meta: RunMeta, now: DateTime<Utc>) -> bool {
        let run = self.entry(run_id, now);
        let mut changed = false;
        if meta.conversation_id.is_some() && run.conversation_id != meta.conversation_id {
            run.conversation_id = meta.conversation_id;
            changed = true;
        }
        if !meta.title.is_empty() && run.title != meta.title {
            run.title = meta.title;
            changed = true;
        }
        if !meta.mode.is_empty() && run.mode != meta.mode {
            run.mode = meta.mode;
            changed = true;
        }
        if meta.model_id.is_some() && run.model_id != meta.model_id {
            run.model_id = meta.model_id;
            changed = true;
        }
        if meta.started_at.is_some() && run.started_at != meta.started_at {
            run.started_at = meta.started_at;
            changed = true;
        }
        if meta.updated_at.is_some() && run.updated_at != meta.updated_at.unwrap_or(run.updated_at)
        {
            run.updated_at = meta.updated_at.unwrap_or(run.updated_at);
            changed = true;
        }
        if let Some(steps) = meta.step_count {
            if steps > run.step_count {
                run.step_count = steps;
                changed = true;
            }
        }
        if let Some(calls) = meta.tool_call_count {
            if calls > run.tool_call_count {
                run.tool_call_count = calls;
                changed = true;
            }
        }
        if meta.input_tokens.is_some() && run.input_tokens != meta.input_tokens.unwrap_or(0) {
            run.input_tokens = meta.input_tokens.unwrap_or(0);
            changed = true;
        }
        if meta.output_tokens.is_some() && run.output_tokens != meta.output_tokens.unwrap_or(0) {
            run.output_tokens = meta.output_tokens.unwrap_or(0);
            changed = true;
        }
        if meta.cache_read_tokens.is_some()
            && run.cache_read_tokens != meta.cache_read_tokens.unwrap_or(0)
        {
            run.cache_read_tokens = meta.cache_read_tokens.unwrap_or(0);
            changed = true;
        }
        if meta.cache_write_tokens.is_some()
            && run.cache_write_tokens != meta.cache_write_tokens.unwrap_or(0)
        {
            run.cache_write_tokens = meta.cache_write_tokens.unwrap_or(0);
            changed = true;
        }
        if meta.estimated_cost_usd.is_some() && run.estimated_cost_usd != meta.estimated_cost_usd {
            run.estimated_cost_usd = meta.estimated_cost_usd;
            changed = true;
        }
        if let Some(tokens) = meta.context_tokens {
            if run.context_tokens != tokens {
                run.context_tokens = tokens;
                changed = true;
            }
        }
        if let Some(window) = meta.context_window {
            if run.context_window != window {
                run.context_window = window;
                changed = true;
            }
        }
        changed
    }

    /// Replace the set of unfinished Runs from an authoritative DB snapshot.
    ///
    /// Terminal entries are kept so "recently finished" survives a resync.
    pub fn sync_active(&mut self, seeded: Vec<AgentRunProgress>, now: DateTime<Utc>) -> bool {
        let ids: HashSet<Uuid> = seeded.iter().map(|run| run.run_id).collect();
        let before: Vec<AgentRunProgress> = self
            .runs
            .values()
            .filter(|run| !run.phase.is_terminal())
            .cloned()
            .collect();
        self.runs
            .retain(|id, run| run.phase.is_terminal() || ids.contains(id));
        for mut run in seeded {
            if run.updated_at == DateTime::<Utc>::default() {
                run.updated_at = now;
            }
            self.runs.insert(run.run_id, run);
        }
        let after: Vec<AgentRunProgress> = self
            .runs
            .values()
            .filter(|run| !run.phase.is_terminal())
            .cloned()
            .collect();
        before != after
    }

    /// Drop approvals that are no longer pending in the executor.
    ///
    /// Covers the expiry sweep and a dropped `tool_approval_resolved` event:
    /// a stale "approval needed" tray badge is worse than no badge.
    pub fn reconcile_approvals(
        &mut self,
        pending_ids: &HashSet<String>,
        now: DateTime<Utc>,
    ) -> bool {
        let mut changed = false;
        for run in self.runs.values_mut() {
            let stale = run
                .pending_approval
                .as_ref()
                .is_some_and(|prompt| !pending_ids.contains(&prompt.approval_id));
            if !stale {
                continue;
            }
            run.pending_approval = None;
            if run.phase == AgentPhase::WaitingApproval {
                run.phase = if run.pending_question.is_some() {
                    AgentPhase::WaitingQuestion
                } else {
                    AgentPhase::Thinking
                };
                run.updated_at = now;
            }
            changed = true;
        }
        changed
    }

    /// Fold one Run event into the projection.
    ///
    /// Returns `true` when something visible (phase, tool, prompt, progress,
    /// usage, completion) changed. Streaming `text` / `reasoning` deltas only
    /// return `true` on the transition into generating / thinking, so callers
    /// never repaint per token.
    pub fn apply(&mut self, event: &RunEvent) -> bool {
        let now = event.created_at;
        let data = &event.data;
        let run_id = event.run_id;
        let kind = event.kind.as_str();

        // Stream events are handled before taking a mutable borrow of the run
        // so the hot token path does not touch unrelated fields.
        if kind == "text" {
            let run = self.entry(run_id, now);
            if let Some(delta) = data.get("delta").and_then(|v| v.as_str()) {
                push_tail(&mut run.last_text, delta, LAST_TEXT_MAX_CHARS);
            }
            run.updated_at = now;
            if matches!(
                run.phase,
                AgentPhase::Queued | AgentPhase::Thinking | AgentPhase::Generating
            ) && run.phase != AgentPhase::Generating
            {
                run.phase = AgentPhase::Generating;
                return true;
            }
            return false;
        }
        if kind == "reasoning" {
            let run = self.entry(run_id, now);
            run.updated_at = now;
            if matches!(
                run.phase,
                AgentPhase::Queued | AgentPhase::Thinking | AgentPhase::Generating
            ) && run.phase != AgentPhase::Thinking
            {
                run.phase = AgentPhase::Thinking;
                return true;
            }
            return false;
        }

        match kind {
            "status" => {
                let Some(status) = data.get("status").and_then(|v| v.as_str()) else {
                    return false;
                };
                let run = self.entry(run_id, now);
                let previous_phase = run.phase;
                let previous_error = run.last_error.clone();
                let previous_summary = run.summary.clone();
                let previous_finished = run.finished_at;
                match status {
                    "queued" => {
                        if !run.phase.is_terminal() {
                            run.phase = AgentPhase::Queued;
                        }
                    }
                    "running" => {
                        if !run.phase.is_terminal() && !run.phase.needs_attention() {
                            run.phase = AgentPhase::Thinking;
                        }
                        if run.started_at.is_none() {
                            run.started_at = Some(now);
                        }
                    }
                    "completed" => {
                        if let Some(steps) = data.get("steps").and_then(|v| v.as_u64()) {
                            run.step_count = run.step_count.max(steps as u32);
                        }
                        if let Some(calls) = data.get("tool_calls").and_then(|v| v.as_u64()) {
                            run.tool_call_count = run.tool_call_count.max(calls as u32);
                        }
                        apply_usage_payload(run, data.get("totals").or_else(|| data.get("usage")));
                        if let Some(cost) = data.get("estimatedCostUsd").and_then(|v| v.as_f64()) {
                            run.estimated_cost_usd = Some(cost);
                        }
                        let summary = data
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| {
                                data.get("reason")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string)
                            })
                            .filter(|text| !text.trim().is_empty())
                            .unwrap_or_else(|| tail_summary(&run.last_text));
                        if !summary.is_empty() {
                            run.summary = Some(summary);
                        }
                        run.phase = AgentPhase::Completed;
                        finish(run, now);
                    }
                    "failed" => {
                        if let Some(steps) = data.get("steps").and_then(|v| v.as_u64()) {
                            run.step_count = run.step_count.max(steps as u32);
                        }
                        apply_usage_payload(run, data.get("totals").or_else(|| data.get("usage")));
                        if let Some(cost) = data.get("estimatedCostUsd").and_then(|v| v.as_f64()) {
                            run.estimated_cost_usd = Some(cost);
                        }
                        run.last_error = data
                            .get("error")
                            .and_then(|v| v.as_str())
                            .map(|v| crate::redact::truncate(v, 400));
                        if run.summary.is_none() {
                            let summary = tail_summary(&run.last_text);
                            if !summary.is_empty() {
                                run.summary = Some(summary);
                            }
                        }
                        run.phase = AgentPhase::Failed;
                        finish(run, now);
                    }
                    "cancelled" => {
                        run.phase = AgentPhase::Cancelled;
                        finish(run, now);
                    }
                    "interrupted" => {
                        run.phase = AgentPhase::Interrupted;
                        finish(run, now);
                    }
                    _ => return false,
                }
                previous_phase != run.phase
                    || previous_error != run.last_error
                    || previous_summary != run.summary
                    || previous_finished != run.finished_at
            }
            "model_started" => {
                let run = self.entry(run_id, now);
                if let Some(model) = data.get("model_id").and_then(|v| v.as_str()) {
                    run.model_id = Some(model.to_string());
                }
                run.step_count = run.step_count.saturating_add(1);
                run.updated_at = now;
                if !run.phase.is_terminal() {
                    // A new model turn means any earlier "waiting for the user"
                    // state has been resolved (even if the matching resolved
                    // event was dropped): never leave a running turn stuck on
                    // an attention badge.
                    if run.phase == AgentPhase::BudgetExtensionPending {
                        run.budget_reason = None;
                    }
                    run.phase = AgentPhase::Thinking;
                    run.current_tool = None;
                }
                true
            }
            "tool_started" => {
                let run = self.entry(run_id, now);
                let name = data
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                let changed = run.phase != AgentPhase::RunningTool
                    || run.current_tool.as_deref() != Some(name.as_str());
                run.current_tool = Some(name);
                run.phase = AgentPhase::RunningTool;
                run.tool_call_count = run.tool_call_count.saturating_add(1);
                run.updated_at = now;
                changed
            }
            "tool_result" | "tool_denied" => {
                let run = self.entry(run_id, now);
                let changed = run.current_tool.is_some() || run.phase == AgentPhase::RunningTool;
                run.current_tool = None;
                if !run.phase.is_terminal() && !run.phase.needs_attention() {
                    run.phase = AgentPhase::Thinking;
                }
                run.updated_at = now;
                changed
            }
            "tool_approval_requested" => {
                let run = self.entry(run_id, now);
                let prompt = ApprovalPromptInfo {
                    approval_id: string_field(data, "approval_id"),
                    tool_call_id: string_field(data, "tool_call_id"),
                    tool_name: string_field(data, "name"),
                    arguments: data
                        .get("arguments")
                        .cloned()
                        .unwrap_or(serde_json::Value::Null),
                    expires_at: parse_datetime(data.get("expires_at")),
                    risk: parse_risk(data.get("risk")),
                    requested_at: Some(now),
                };
                let changed = run.pending_approval.as_ref() != Some(&prompt)
                    || run.phase != AgentPhase::WaitingApproval;
                run.pending_approval = Some(prompt);
                run.current_tool = None;
                run.phase = AgentPhase::WaitingApproval;
                run.updated_at = now;
                changed
            }
            "tool_approval_resolved" => {
                let run = self.entry(run_id, now);
                let id = data.get("approval_id").and_then(|v| v.as_str());
                let matches = match (run.pending_approval.as_ref(), id) {
                    (Some(prompt), Some(id)) => prompt.approval_id == id,
                    (Some(_), None) => true,
                    (None, _) => false,
                };
                if !matches {
                    return false;
                }
                run.pending_approval = None;
                if run.phase == AgentPhase::WaitingApproval {
                    run.phase = if run.pending_question.is_some() {
                        AgentPhase::WaitingQuestion
                    } else {
                        AgentPhase::Thinking
                    };
                }
                run.updated_at = now;
                true
            }
            "tool_approval_extended" => {
                let run = self.entry(run_id, now);
                let id = data.get("approval_id").and_then(|v| v.as_str());
                let expires = parse_datetime(data.get("expires_at"));
                let Some(prompt) = run.pending_approval.as_mut() else {
                    return false;
                };
                if id.is_some_and(|id| prompt.approval_id != id) {
                    return false;
                }
                if prompt.expires_at != expires {
                    prompt.expires_at = expires;
                    true
                } else {
                    false
                }
            }
            "question_requested" => {
                let run = self.entry(run_id, now);
                let options = data
                    .get("options")
                    .and_then(|v| v.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                let label = item.get("label").and_then(|v| v.as_str())?;
                                let description = item
                                    .get("description")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default();
                                Some(QuestionOptionInfo {
                                    label: label.to_string(),
                                    description: description.to_string(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let prompt = QuestionPromptInfo {
                    question_id: string_field(data, "question_id"),
                    question: data
                        .get("question")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    options,
                    multi_select: data
                        .get("multi_select")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    recommended: data
                        .get("recommended")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    timeout_secs: data.get("timeout_secs").and_then(|v| v.as_u64()),
                    asked_at: Some(now),
                };
                let changed = run.pending_question.as_ref() != Some(&prompt)
                    || run.phase != AgentPhase::WaitingQuestion;
                run.pending_question = Some(prompt);
                run.current_tool = None;
                run.phase = AgentPhase::WaitingQuestion;
                run.updated_at = now;
                changed
            }
            "question_resolved" => {
                let run = self.entry(run_id, now);
                let id = data.get("question_id").and_then(|v| v.as_str());
                let matches = match (run.pending_question.as_ref(), id) {
                    (Some(prompt), Some(id)) => prompt.question_id == id,
                    (Some(_), None) => true,
                    (None, _) => false,
                };
                if !matches {
                    return false;
                }
                run.pending_question = None;
                if run.phase == AgentPhase::WaitingQuestion {
                    run.phase = if run.pending_approval.is_some() {
                        AgentPhase::WaitingApproval
                    } else {
                        AgentPhase::Thinking
                    };
                }
                run.updated_at = now;
                true
            }
            "budget_extension_requested" => {
                let run = self.entry(run_id, now);
                let reason = data
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|v| crate::redact::truncate(v, 240));
                let changed =
                    run.phase != AgentPhase::BudgetExtensionPending || run.budget_reason != reason;
                run.budget_reason = reason;
                run.phase = AgentPhase::BudgetExtensionPending;
                run.updated_at = now;
                changed
            }
            "budget_extension_resolved" => {
                let run = self.entry(run_id, now);
                let changed =
                    run.phase == AgentPhase::BudgetExtensionPending || run.budget_reason.is_some();
                if changed {
                    run.budget_reason = None;
                    if run.phase == AgentPhase::BudgetExtensionPending {
                        run.phase = AgentPhase::Thinking;
                    }
                    run.updated_at = now;
                }
                changed
            }
            "todo_list" => {
                let run = self.entry(run_id, now);
                let todos: Vec<TodoItemInfo> = data
                    .get("todos")
                    .and_then(|v| v.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .map(|item| TodoItemInfo {
                                id: item
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_string(),
                                content: item
                                    .get("content")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_string(),
                                status: item
                                    .get("status")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("pending")
                                    .to_string(),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let changed = run.todos != todos;
                if changed {
                    run.todos = todos;
                    run.updated_at = now;
                }
                changed
            }
            "usage" => {
                let run = self.entry(run_id, now);
                let before = (
                    run.input_tokens,
                    run.output_tokens,
                    run.cache_read_tokens,
                    run.cache_write_tokens,
                    run.estimated_cost_usd,
                    run.context_tokens,
                    run.context_window,
                );
                apply_usage_payload(run, Some(data));
                let after = (
                    run.input_tokens,
                    run.output_tokens,
                    run.cache_read_tokens,
                    run.cache_write_tokens,
                    run.estimated_cost_usd,
                    run.context_tokens,
                    run.context_window,
                );
                before != after
            }
            "error" => {
                let run = self.entry(run_id, now);
                let error = data
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|v| crate::redact::truncate(v, 400));
                let changed = error != run.last_error;
                run.last_error = error;
                run.updated_at = now;
                changed
            }
            _ => false,
        }
    }

    /// Build the public snapshot.
    pub fn snapshot(&self, now: DateTime<Utc>) -> AgentStatusSnapshot {
        let mut runs: Vec<AgentRunProgress> = self
            .runs
            .values()
            .filter(|run| run.phase.is_active())
            .cloned()
            .collect();
        runs.sort_by(|a, b| {
            let a_rank = phase_sort_rank(a.phase);
            let b_rank = phase_sort_rank(b.phase);
            a_rank
                .cmp(&b_rank)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });

        let ttl = self.recent_ttl;
        let mut recent: Vec<AgentRunProgress> = self
            .runs
            .values()
            .filter(|run| {
                run.phase.is_terminal()
                    && now.signed_duration_since(run.finished_at.unwrap_or(run.updated_at)) <= ttl
            })
            .cloned()
            .collect();
        recent.sort_by(|a, b| {
            b.finished_at
                .unwrap_or(b.updated_at)
                .cmp(&a.finished_at.unwrap_or(a.updated_at))
        });
        recent.truncate(MAX_RECENT);

        let approval_count = runs
            .iter()
            .filter(|run| run.phase == AgentPhase::WaitingApproval)
            .count();
        let question_count = runs
            .iter()
            .filter(|run| run.phase == AgentPhase::WaitingQuestion)
            .count();
        let budget_count = runs
            .iter()
            .filter(|run| run.phase == AgentPhase::BudgetExtensionPending)
            .count();
        let attention_count = approval_count + question_count + budget_count;
        let running_count = runs.len().saturating_sub(attention_count);

        AgentStatusSnapshot {
            generated_at: now,
            runs,
            recent_count: recent.len(),
            recent,
            running_count,
            attention_count,
            approval_count,
            question_count,
            budget_count,
        }
    }
}

fn phase_sort_rank(phase: AgentPhase) -> u8 {
    match phase {
        AgentPhase::WaitingApproval => 0,
        AgentPhase::WaitingQuestion => 1,
        AgentPhase::BudgetExtensionPending => 2,
        AgentPhase::RunningTool => 3,
        AgentPhase::Generating => 4,
        AgentPhase::Thinking => 5,
        AgentPhase::Queued => 6,
        _ => 7,
    }
}

fn finish(run: &mut AgentRunProgress, now: DateTime<Utc>) {
    // Capture the timestamp on the first terminal transition; never move it
    // when a replay or resync re-applies the same terminal status.
    if run.finished_at.is_none() {
        run.finished_at = Some(now);
    }
    run.updated_at = now;
    run.current_tool = None;
    run.pending_approval = None;
    run.pending_question = None;
    run.budget_reason = None;
}

fn string_field(data: &serde_json::Value, key: &str) -> String {
    data.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

fn parse_datetime(value: Option<&serde_json::Value>) -> Option<DateTime<Utc>> {
    value
        .and_then(|v| v.as_str())
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_risk(value: Option<&serde_json::Value>) -> Option<RiskInfo> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    let level = value.get("level").and_then(|v| v.as_str())?.to_string();
    let reasons = value
        .get("reasons")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .map(|item| RiskReasonInfo {
                    code: string_field(item, "code"),
                    detail: string_field(item, "detail"),
                })
                .collect()
        })
        .unwrap_or_default();
    Some(RiskInfo { level, reasons })
}

fn num_field(data: &serde_json::Value, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|key| data.get(*key).and_then(|v| v.as_u64()))
}

fn float_field(data: &serde_json::Value, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|key| {
        data.get(*key)
            .and_then(|v| v.as_f64().or_else(|| v.as_i64().map(|n| n as f64)))
    })
}

fn apply_usage_payload(run: &mut AgentRunProgress, payload: Option<&serde_json::Value>) {
    let Some(data) = payload else {
        return;
    };
    if let Some(v) = num_field(data, &["inputTokens", "input_tokens"]) {
        run.input_tokens = v;
    }
    if let Some(v) = num_field(data, &["outputTokens", "output_tokens"]) {
        run.output_tokens = v;
    }
    if let Some(v) = num_field(data, &["cacheReadTokens", "cache_read_tokens"]) {
        run.cache_read_tokens = v;
    }
    if let Some(v) = num_field(data, &["cacheWriteTokens", "cache_write_tokens"]) {
        run.cache_write_tokens = v;
    }
    if let Some(v) = num_field(data, &["contextTokens", "context_tokens"]) {
        run.context_tokens = v;
    }
    if let Some(v) = num_field(data, &["contextWindow", "context_window"]) {
        run.context_window = v as u32;
    }
    if let Some(v) = float_field(data, &["estimatedCostUsd", "estimated_cost_usd"]) {
        run.estimated_cost_usd = Some(v);
    }
}

fn push_tail(buffer: &mut String, delta: &str, max_chars: usize) {
    buffer.push_str(delta);
    let len = buffer.chars().count();
    if len > max_chars {
        let skip = len - max_chars;
        let cut = buffer
            .char_indices()
            .nth(skip)
            .map(|(idx, _)| idx)
            .unwrap_or(0);
        buffer.drain(..cut);
    }
}

fn tail_summary(last_text: &str) -> String {
    let trimmed = last_text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let count = trimmed.chars().count();
    if count <= SUMMARY_MAX_CHARS {
        return trimmed.to_string();
    }
    let start = count - SUMMARY_MAX_CHARS;
    let cut = trimmed
        .char_indices()
        .nth(start)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    format!("…{}", &trimmed[cut..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(run_id: Uuid, sequence: i64, kind: &str, data: serde_json::Value) -> RunEvent {
        RunEvent {
            run_id,
            sequence,
            kind: kind.to_string(),
            data,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn follows_tool_and_phase_transitions() {
        let mut reducer = AgentStatusReducer::new();
        let id = Uuid::new_v4();
        assert!(reducer.apply(&event(
            id,
            1,
            "status",
            json!({ "status": "running", "mode": "agent" })
        )));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);

        assert!(reducer.apply(&event(
            id,
            2,
            "tool_started",
            json!({ "name": "terminal", "tool_call_id": "t1" })
        )));
        let run = reducer.run(id).unwrap();
        assert_eq!(run.phase, AgentPhase::RunningTool);
        assert_eq!(run.current_tool.as_deref(), Some("terminal"));
        assert_eq!(run.tool_call_count, 1);

        // A stream delta keeps the tool phase and does not request a repaint.
        for i in 0..50 {
            assert!(!reducer.apply(&event(id, 3 + i, "text", json!({ "delta": "hello" }))));
        }
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::RunningTool);

        assert!(reducer.apply(&event(
            id,
            100,
            "tool_result",
            json!({ "name": "terminal", "tool_call_id": "t1" })
        )));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);
        assert!(reducer.run(id).unwrap().current_tool.is_none());

        assert!(reducer.apply(&event(id, 101, "model_started", json!({ "model_id": "m" }))));
        assert_eq!(reducer.run(id).unwrap().step_count, 1);
        assert!(reducer.apply(&event(id, 102, "text", json!({ "delta": "Hi" }))));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Generating);
        assert!(!reducer.apply(&event(id, 103, "text", json!({ "delta": "!" }))));
    }

    #[test]
    fn approval_question_and_budget_are_distinct_attention_states() {
        let mut reducer = AgentStatusReducer::new();
        let id = Uuid::new_v4();
        reducer.seed_run(AgentRunProgress {
            run_id: id,
            title: "Thread".into(),
            conversation_id: Some(Uuid::new_v4()),
            phase: AgentPhase::Thinking,
            updated_at: Utc::now(),
            ..Default::default()
        });

        reducer.apply(&event(
            id,
            1,
            "tool_approval_requested",
            json!({
                "approval_id": "a1",
                "tool_call_id": "t1",
                "name": "terminal",
                "arguments": { "command": "rm -rf build" },
                "expires_at": "2030-01-01T00:00:00Z",
                "risk": { "level": "dangerous", "reasons": [{ "code": "rm", "detail": "rm -rf" }] }
            }),
        ));
        let run = reducer.run(id).unwrap();
        assert_eq!(run.phase, AgentPhase::WaitingApproval);
        let approval = run.pending_approval.as_ref().unwrap();
        assert_eq!(approval.tool_name, "terminal");
        assert!(approval.risk.as_ref().unwrap().is_dangerous());
        assert_eq!(
            approval.expires_at.unwrap().to_rfc3339(),
            "2030-01-01T00:00:00+00:00"
        );

        // Extension only moves the deadline.
        assert!(reducer.apply(&event(
            id,
            2,
            "tool_approval_extended",
            json!({ "approval_id": "a1", "expires_at": "2030-01-01T01:00:00Z" })
        )));
        assert_eq!(
            reducer
                .run(id)
                .unwrap()
                .pending_approval
                .as_ref()
                .unwrap()
                .expires_at
                .unwrap()
                .to_rfc3339(),
            "2030-01-01T01:00:00+00:00"
        );

        // A stale resolved event for another prompt is ignored.
        assert!(!reducer.apply(&event(
            id,
            3,
            "tool_approval_resolved",
            json!({ "approval_id": "other", "granted": true })
        )));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::WaitingApproval);

        assert!(reducer.apply(&event(
            id,
            4,
            "tool_approval_resolved",
            json!({ "approval_id": "a1", "granted": true })
        )));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);
        assert!(reducer.run(id).unwrap().pending_approval.is_none());

        reducer.apply(&event(
            id,
            5,
            "question_requested",
            json!({
                "question_id": "q1",
                "question": "Which?",
                "options": [{ "label": "A", "description": "First" }, { "label": "B" }],
                "multi_select": true,
                "recommended": "A"
            }),
        ));
        let run = reducer.run(id).unwrap();
        assert_eq!(run.phase, AgentPhase::WaitingQuestion);
        assert_eq!(run.pending_question.as_ref().unwrap().options.len(), 2);
        assert!(run.pending_question.as_ref().unwrap().multi_select);

        reducer.apply(&event(
            id,
            6,
            "question_resolved",
            json!({ "question_id": "q1", "accepted": true }),
        ));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);

        reducer.apply(&event(
            id,
            7,
            "budget_extension_requested",
            json!({ "reason": "step limit reached" }),
        ));
        assert_eq!(
            reducer.run(id).unwrap().phase,
            AgentPhase::BudgetExtensionPending
        );
        reducer.apply(&event(
            id,
            8,
            "budget_extension_resolved",
            json!({ "granted": true }),
        ));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);
    }

    #[test]
    fn completion_moves_run_to_recent_with_usage_and_summary() {
        let mut reducer = AgentStatusReducer::with_recent_ttl(Duration::seconds(60));
        let id = Uuid::new_v4();
        reducer.seed_run(AgentRunProgress {
            run_id: id,
            title: "Fix tests".into(),
            conversation_id: Some(Uuid::new_v4()),
            phase: AgentPhase::Generating,
            updated_at: Utc::now(),
            ..Default::default()
        });
        reducer.apply(&event(id, 1, "text", json!({ "delta": "All tests pass." })));
        reducer.apply(&event(
            id,
            2,
            "status",
            json!({
                "status": "completed",
                "steps": 4,
                "tool_calls": 7,
                "totals": {
                    "inputTokens": 100,
                    "outputTokens": 20,
                    "cacheReadTokens": 5,
                    "cacheWriteTokens": 0,
                    "estimatedCostUsd": 0.01
                }
            }),
        ));
        let now = Utc::now();
        let snap = reducer.snapshot(now);
        assert!(snap.runs.is_empty());
        assert_eq!(snap.recent.len(), 1);
        assert_eq!(snap.recent[0].phase, AgentPhase::Completed);
        assert_eq!(snap.recent[0].step_count, 4);
        assert_eq!(snap.recent[0].tool_call_count, 7);
        assert_eq!(snap.recent[0].total_tokens(), 125);
        assert_eq!(snap.recent[0].summary.as_deref(), Some("All tests pass."));
        assert_eq!(snap.recent[0].estimated_cost_usd, Some(0.01));

        // Retention expires after the TTL.
        assert!(reducer.prune(now + Duration::seconds(120)));
        assert!(reducer
            .snapshot(now + Duration::seconds(120))
            .recent
            .is_empty());
    }

    #[test]
    fn failed_run_keeps_error_and_clears_prompts() {
        let mut reducer = AgentStatusReducer::new();
        let id = Uuid::new_v4();
        reducer.apply(&event(
            id,
            1,
            "tool_approval_requested",
            json!({ "approval_id": "a", "name": "terminal" }),
        ));
        reducer.apply(&event(
            id,
            2,
            "status",
            json!({ "status": "failed", "error": "provider exploded" }),
        ));
        let run = reducer.run(id).unwrap();
        assert_eq!(run.phase, AgentPhase::Failed);
        assert_eq!(run.last_error.as_deref(), Some("provider exploded"));
        assert!(run.pending_approval.is_none());
        let snap = reducer.snapshot(Utc::now());
        assert_eq!(
            snap.recent[0].last_error.as_deref(),
            Some("provider exploded")
        );
    }

    #[test]
    fn todo_progress_and_sorting() {
        let mut reducer = AgentStatusReducer::new();
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let t = Utc::now();
        reducer.seed_run(AgentRunProgress {
            run_id: a,
            title: "A".into(),
            phase: AgentPhase::Thinking,
            updated_at: t,
            ..Default::default()
        });
        reducer.seed_run(AgentRunProgress {
            run_id: b,
            title: "B".into(),
            phase: AgentPhase::WaitingApproval,
            updated_at: t,
            ..Default::default()
        });
        reducer.apply(&event(
            a,
            1,
            "todo_list",
            json!({ "todos": [
                { "id": "1", "content": "Read", "status": "completed" },
                { "id": "2", "content": "Edit", "status": "in_progress" },
                { "id": "3", "content": "Test", "status": "pending" }
            ]}),
        ));
        let run = reducer.run(a).unwrap();
        assert_eq!(run.todo_done(), 1);
        assert_eq!(run.todo_total(), 3);
        assert_eq!(
            run.current_todo().map(|item| item.content.as_str()),
            Some("Edit")
        );

        let snap = reducer.snapshot(t);
        assert_eq!(snap.runs[0].run_id, b, "attention-needing runs sort first");
        assert_eq!(snap.attention_count, 1);
        assert_eq!(snap.running_count, 1);
        assert_eq!(snap.approval_count, 1);
    }

    #[test]
    fn reconcile_approvals_clears_expired_prompt() {
        let mut reducer = AgentStatusReducer::new();
        let id = Uuid::new_v4();
        reducer.apply(&event(
            id,
            1,
            "tool_approval_requested",
            json!({ "approval_id": "a1", "name": "terminal" }),
        ));
        let mut pending = HashSet::new();
        pending.insert("a1".to_string());
        assert!(!reducer.reconcile_approvals(&pending, Utc::now()));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::WaitingApproval);

        pending.clear();
        assert!(reducer.reconcile_approvals(&pending, Utc::now()));
        assert_eq!(reducer.run(id).unwrap().phase, AgentPhase::Thinking);
        assert!(reducer.run(id).unwrap().pending_approval.is_none());
    }

    #[test]
    fn metadata_updates_never_blank_known_values() {
        let mut reducer = AgentStatusReducer::new();
        let id = Uuid::new_v4();
        let conv = Uuid::new_v4();
        assert!(reducer.apply_meta(
            id,
            RunMeta {
                conversation_id: Some(conv),
                title: "My thread".into(),
                mode: "agent".into(),
                started_at: Some(Utc::now()),
                ..Default::default()
            },
            Utc::now(),
        ));
        let run = reducer.run(id).unwrap();
        assert_eq!(run.conversation_id, Some(conv));
        assert_eq!(run.title, "My thread");
        assert_eq!(run.mode, "agent");
        assert!(!reducer.needs_meta(id));

        // An empty query result (e.g. deleted row) must not erase the title.
        reducer.apply_meta(id, RunMeta::default(), Utc::now());
        assert_eq!(reducer.run(id).unwrap().title, "My thread");
    }

    #[test]
    fn sync_active_replaces_stale_active_runs_and_keeps_recent() {
        let mut reducer = AgentStatusReducer::new();
        let stale = Uuid::new_v4();
        let recent = Uuid::new_v4();
        let now = Utc::now();
        reducer.seed_run(AgentRunProgress {
            run_id: stale,
            phase: AgentPhase::Thinking,
            updated_at: now,
            ..Default::default()
        });
        reducer.apply(&event(
            recent,
            1,
            "status",
            json!({ "status": "completed" }),
        ));
        let fresh = Uuid::new_v4();
        assert!(reducer.sync_active(
            vec![AgentRunProgress {
                run_id: fresh,
                title: "Fresh".into(),
                phase: AgentPhase::WaitingApproval,
                updated_at: now,
                ..Default::default()
            }],
            now,
        ));
        assert!(!reducer.has_run(stale));
        assert!(reducer.has_run(fresh));
        assert!(reducer.has_run(recent));
        let snap = reducer.snapshot(now);
        assert_eq!(snap.runs.len(), 1);
        assert_eq!(snap.runs[0].run_id, fresh);
        assert_eq!(snap.attention_count, 1);
        assert_eq!(snap.recent.len(), 1);
    }

    #[test]
    fn tail_summary_handles_multibyte_text() {
        let text = "あ".repeat(300);
        let summary = tail_summary(&text);
        assert!(summary.starts_with('…'));
        assert_eq!(summary.chars().count(), SUMMARY_MAX_CHARS + 1);
        let mut buffer = String::new();
        for _ in 0..100 {
            push_tail(&mut buffer, "日本語", 10);
        }
        assert!(buffer.chars().count() <= 10);
        assert!(buffer.is_char_boundary(0));
    }
}
