//! Pure projection from the shared agent-status snapshot into the JSON state
//! consumed by the Swift WidgetKit extension.

use chrono::{DateTime, Utc};
use mixd_core::agent_status::{AgentPhase, AgentRunProgress, AgentStatusSnapshot};
use serde::{Deserialize, Serialize};

/// Keep the expanded menu bar view readable and well below ActivityKit's
/// 4 KB combined attributes + content-state limit.
pub const MAX_ACTIVITY_ROWS: usize = 3;
/// ActivityKit rejects static + dynamic state above 4 KB.
pub const MAX_ACTIVITY_BYTES: usize = 4096;
const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunActivityRow {
    pub run_id: String,
    pub title: String,
    pub phase: String,
    pub phase_label: String,
    pub detail: String,
    pub todo_done: u32,
    pub todo_total: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunActivityContent {
    pub schema_version: u32,
    pub language: String,
    pub running_count: usize,
    pub attention_count: usize,
    pub primary_run_id: Option<String>,
    pub runs: Vec<RunActivityRow>,
}

fn phase_key(phase: AgentPhase) -> &'static str {
    match phase {
        AgentPhase::Queued => "queued",
        AgentPhase::Thinking => "thinking",
        AgentPhase::Generating => "generating",
        AgentPhase::RunningTool => "running_tool",
        AgentPhase::WaitingApproval => "waiting_approval",
        AgentPhase::WaitingQuestion => "waiting_question",
        AgentPhase::BudgetExtensionPending => "budget_extension_pending",
        AgentPhase::Completed => "completed",
        AgentPhase::Failed => "failed",
        AgentPhase::Cancelled => "cancelled",
        AgentPhase::Interrupted => "interrupted",
    }
}

fn generic_title(phase: AgentPhase, language: &str) -> String {
    let ja = language == "ja";
    match phase {
        AgentPhase::Completed
        | AgentPhase::Failed
        | AgentPhase::Cancelled
        | AgentPhase::Interrupted => if ja {
            "終了したタスク"
        } else {
            "Finished task"
        }
        .to_string(),
        _ => if ja {
            "実行中のタスク"
        } else {
            "Running task"
        }
        .to_string(),
    }
}

fn row(
    run: &AgentRunProgress,
    language: &str,
    now: DateTime<Utc>,
    show_details: bool,
) -> RunActivityRow {
    RunActivityRow {
        run_id: run.run_id.to_string(),
        title: if show_details {
            crate::tray::display_title_plain(run, language)
        } else {
            generic_title(run.phase, language)
        },
        phase: phase_key(run.phase).to_string(),
        phase_label: crate::tray::phase_label(
            run.phase,
            if show_details {
                run.current_tool.as_deref()
            } else {
                None
            },
            language,
        ),
        detail: if show_details {
            crate::tray::activity_detail(run, language, now)
        } else {
            String::new()
        },
        todo_done: run.todo_done(),
        todo_total: run.todo_total(),
    }
}

/// Build the content state for active runs, preserving the snapshot's
/// attention-first ordering and focusing the first attention-needing Run.
pub fn build_active_content(
    snapshot: &AgentStatusSnapshot,
    language: &str,
    now: DateTime<Utc>,
    show_details: bool,
) -> Option<RunActivityContent> {
    if snapshot.runs.is_empty() {
        return None;
    }
    let runs: Vec<RunActivityRow> = snapshot
        .runs
        .iter()
        .take(MAX_ACTIVITY_ROWS)
        .map(|run| row(run, language, now, show_details))
        .collect();
    let focus = snapshot
        .runs
        .iter()
        .find(|run| run.phase.needs_attention())
        .or_else(|| snapshot.runs.first());
    let content = RunActivityContent {
        schema_version: SCHEMA_VERSION,
        language: if language == "ja" { "ja" } else { "en" }.to_string(),
        running_count: snapshot.running_count,
        attention_count: snapshot.attention_count,
        primary_run_id: focus.map(|run| run.run_id.to_string()),
        runs,
    };
    Some(fit_within_limit(content))
}

/// Build the brief final presentation when the last active run finishes.
pub fn build_final_content(
    snapshot: &AgentStatusSnapshot,
    language: &str,
    now: DateTime<Utc>,
    show_details: bool,
) -> Option<RunActivityContent> {
    let run = snapshot.recent.first()?;
    let entry = row(run, language, now, show_details);
    Some(fit_within_limit(RunActivityContent {
        schema_version: SCHEMA_VERSION,
        language: if language == "ja" { "ja" } else { "en" }.to_string(),
        running_count: 0,
        attention_count: 0,
        primary_run_id: Some(entry.run_id.clone()),
        runs: vec![entry],
    }))
}

/// Hard guarantee against the 4 KB ActivityKit limit: trim rows (and, as a
/// last resort, the detail/title) until the serialized JSON fits.
fn fit_within_limit(mut content: RunActivityContent) -> RunActivityContent {
    while serialized_len(&content) > MAX_ACTIVITY_BYTES && content.runs.len() > 1 {
        content.runs.pop();
    }
    if serialized_len(&content) > MAX_ACTIVITY_BYTES {
        for run in &mut content.runs {
            run.title = mixd_core::redact::truncate(&run.title, 24);
            run.detail = mixd_core::redact::truncate(&run.detail, 24);
            run.phase_label = mixd_core::redact::truncate(&run.phase_label, 24);
        }
    }
    content
}

fn serialized_len(content: &RunActivityContent) -> usize {
    serde_json::to_vec(content)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mixd_core::agent_status::{ApprovalPromptInfo, QuestionPromptInfo};

    fn run(phase: AgentPhase, title: &str) -> AgentRunProgress {
        AgentRunProgress {
            run_id: uuid::Uuid::new_v4(),
            title: title.to_string(),
            mode: "agent".to_string(),
            phase,
            ..AgentRunProgress::default()
        }
    }

    #[test]
    fn active_content_focuses_attention_and_caps_rows() {
        // `AgentStatusSnapshot.runs` is already ordered attention-first by the
        // reducer; mirror that here.
        let mut runs: Vec<AgentRunProgress> = (0..5)
            .map(|index| run(AgentPhase::RunningTool, &format!("Run {index}")))
            .collect();
        runs[0].phase = AgentPhase::WaitingApproval;
        runs[0].pending_approval = Some(ApprovalPromptInfo {
            approval_id: "a1".to_string(),
            tool_call_id: "t1".to_string(),
            tool_name: "terminal".to_string(),
            ..ApprovalPromptInfo::default()
        });
        let snapshot = AgentStatusSnapshot {
            runs,
            running_count: 4,
            attention_count: 1,
            ..AgentStatusSnapshot::default()
        };
        let content = build_active_content(&snapshot, "ja", Utc::now(), true).unwrap();
        assert_eq!(content.runs.len(), MAX_ACTIVITY_ROWS);
        assert_eq!(
            content.primary_run_id.as_deref(),
            Some(content.runs[0].run_id.as_str())
        );
        assert_eq!(content.runs[0].phase, "waiting_approval");
        assert_eq!(content.runs[0].phase_label, "承認待ち");
        assert!(content.runs[0].detail.contains("terminal"));
        assert_eq!(content.running_count, 4);
        assert_eq!(content.attention_count, 1);
        assert!(serde_json::to_vec(&content).unwrap().len() <= MAX_ACTIVITY_BYTES);
    }

    #[test]
    fn question_detail_is_redacted_and_truncated() {
        let mut waiting = run(AgentPhase::WaitingQuestion, "Thread");
        waiting.pending_question = Some(QuestionPromptInfo {
            question_id: "q1".to_string(),
            question: "x".repeat(2000),
            ..QuestionPromptInfo::default()
        });
        let content = build_active_content(
            &AgentStatusSnapshot {
                runs: vec![waiting],
                ..Default::default()
            },
            "en",
            Utc::now(),
            true,
        )
        .unwrap();
        assert!(content.runs[0].detail.chars().count() <= 72);
        assert!(serde_json::to_vec(&content).unwrap().len() <= MAX_ACTIVITY_BYTES);
    }

    #[test]
    fn oversized_titles_still_fit_the_limit() {
        let runs: Vec<AgentRunProgress> = (0..3)
            .map(|_| run(AgentPhase::RunningTool, &"題".repeat(4000)))
            .collect();
        let snapshot = AgentStatusSnapshot {
            runs,
            running_count: 3,
            ..AgentStatusSnapshot::default()
        };
        let content = build_active_content(&snapshot, "ja", Utc::now(), true).unwrap();
        assert!(serde_json::to_vec(&content).unwrap().len() <= MAX_ACTIVITY_BYTES);
        assert!(content
            .runs
            .iter()
            .all(|row| row.title.chars().count() <= 48));
    }

    #[test]
    fn empty_active_list_produces_no_content() {
        assert!(
            build_active_content(&AgentStatusSnapshot::default(), "en", Utc::now(), true).is_none()
        );
        assert!(
            build_final_content(&AgentStatusSnapshot::default(), "en", Utc::now(), true).is_none()
        );
    }

    #[test]
    fn hiding_details_keeps_titles_and_free_text_off_the_lock_screen() {
        let mut waiting = run(AgentPhase::WaitingQuestion, "Secret project title");
        waiting.pending_question = Some(QuestionPromptInfo {
            question_id: "q1".to_string(),
            question: "My private question".to_string(),
            ..QuestionPromptInfo::default()
        });
        let snapshot = AgentStatusSnapshot {
            runs: vec![waiting],
            running_count: 1,
            ..AgentStatusSnapshot::default()
        };
        let content = build_active_content(&snapshot, "en", Utc::now(), false).unwrap();
        assert_eq!(content.runs[0].title, "Running task");
        assert!(content.runs[0].detail.is_empty());
        assert_eq!(content.runs[0].phase, "waiting_question");
        assert!(!serde_json::to_string(&content)
            .unwrap()
            .contains("Secret project title"));
        assert!(!serde_json::to_string(&content)
            .unwrap()
            .contains("My private question"));
    }

    #[test]
    fn shared_swift_fixture_round_trips_the_wire_contract() {
        // The same fixture is decoded by the Swift bridge/extension contract
        // check. Keeping both sides on one file catches field renames that
        // would otherwise fail only at runtime inside ActivityKit.
        let raw = include_str!("../../macos/shared/content-state.example.json");
        let fixture: serde_json::Value = serde_json::from_str(raw).unwrap();
        let content: RunActivityContent = serde_json::from_str(raw).unwrap();
        assert_eq!(serde_json::to_value(&content).unwrap(), fixture);
    }

    #[test]
    fn final_content_uses_the_most_recent_terminal_run() {
        let mut finished = run(AgentPhase::Completed, "Finished thread");
        finished.summary = Some("All done".to_string());
        let snapshot = AgentStatusSnapshot {
            recent: vec![finished],
            recent_count: 1,
            ..AgentStatusSnapshot::default()
        };
        let content = build_final_content(&snapshot, "en", Utc::now(), true).unwrap();
        assert_eq!(content.runs.len(), 1);
        assert_eq!(content.runs[0].phase, "completed");
        assert_eq!(content.runs[0].phase_label, "Completed");
        assert_eq!(content.running_count, 0);
    }
}
