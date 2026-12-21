//! macOS Live Activities for the aggregate agent status.
//!
//! The same [`mixd_core::agent_status::AgentStatusSnapshot`] that drives the
//! tray, the popover panel and desktop notifications is projected into one
//! aggregate Live Activity on macOS 27.3 and newer. On other platforms (or
//! when the feature is unavailable) this module is a no-op.
//!
//! The WidgetKit extension and ActivityKit UI live in `app/macos/`; this
//! module owns the lifecycle decisions (when to start, update, defer, end and
//! respect a user dismissal), throttling and the JSON contract.

mod host;
mod model;

use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use mixd_core::agent_status::AgentStatusSnapshot;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

pub use host::ActivityHost;
use host::{
    AVAILABILITY_EXTENSION_MISSING, AVAILABILITY_OS_UNSUPPORTED, AVAILABILITY_READY,
    AVAILABILITY_SYSTEM_DISABLED,
};
pub use model::{
    build_active_content, build_final_content, RunActivityContent, RunActivityRow,
    MAX_ACTIVITY_BYTES, MAX_ACTIVITY_ROWS,
};

/// How long an Activity's content is considered fresh without an update.
const STALE_SECONDS: f64 = 90.0;
/// Refresh `staleDate` at most this often while a run stays in one phase.
const REFRESH_INTERVAL: Duration = Duration::from_secs(180);
/// Keep a finished Activity visible briefly so the final status can be read.
const FINAL_DISMISS_SECONDS: f64 = 8.0;

/// Settings pane status for the Live Activity integration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveActivityStatus {
    /// The OS supports Live Activities and the extension is bundled.
    pub supported: bool,
    /// The user allows Live Activities for this app in System Settings.
    pub authorized: bool,
    /// The in-app setting is on (and the app is not in safe mode).
    pub enabled: bool,
    /// An Activity is currently active in the system.
    pub active: bool,
    /// Machine-readable reason shown in Settings when something blocks it.
    pub reason: Option<String>,
}

struct Inner {
    enabled: bool,
    safe_mode: bool,
    /// Whether Run titles/free-text details may appear in the Activity.
    show_details: bool,
    last_signature: Option<String>,
    last_synced_at: Option<Instant>,
    active_signature: String,
    seen_active: bool,
    suppressed_signature: Option<String>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            enabled: true,
            safe_mode: false,
            show_details: false,
            last_signature: None,
            last_synced_at: None,
            active_signature: String::new(),
            seen_active: false,
            suppressed_signature: None,
        }
    }
}

/// Shared, Tauri-managed state. Serialises lifecycle changes behind a short
/// mutex; the FFI call itself only enqueues work on Swift's main actor.
pub struct LiveActivityManager {
    host: std::sync::Arc<dyn ActivityHost>,
    inner: Mutex<Inner>,
}

impl LiveActivityManager {
    pub fn new(host: std::sync::Arc<dyn ActivityHost>, enabled: bool, safe_mode: bool) -> Self {
        Self {
            host,
            inner: Mutex::new(Inner {
                enabled,
                safe_mode,
                ..Inner::default()
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.lock().enabled = enabled;
    }

    pub fn set_show_details(&self, show_details: bool) {
        self.lock().show_details = show_details;
    }

    pub fn status(&self) -> LiveActivityStatus {
        let availability = self.host.availability();
        let active = self.host.active_count() > 0;
        let inner = self.lock();
        let supported = availability >= AVAILABILITY_SYSTEM_DISABLED;
        let authorized = availability == AVAILABILITY_READY;
        let enabled = inner.enabled && !inner.safe_mode;
        let reason = if availability <= AVAILABILITY_OS_UNSUPPORTED {
            Some("os_unsupported")
        } else if availability == AVAILABILITY_EXTENSION_MISSING {
            Some("extension_missing")
        } else if inner.safe_mode {
            Some("safe_mode")
        } else if !inner.enabled {
            Some("disabled")
        } else if availability == AVAILABILITY_SYSTEM_DISABLED {
            Some("system_disabled")
        } else {
            None
        };
        LiveActivityStatus {
            supported,
            authorized,
            enabled,
            active,
            reason: reason.map(str::to_string),
        }
    }

    /// React to a new snapshot (status watcher publish, settings save or
    /// window activation).
    pub fn apply(&self, snapshot: &AgentStatusSnapshot, language: &str) {
        self.apply_inner(snapshot, language, Utc::now(), false);
    }

    /// Periodic retry/refresh from the status watcher. Covers a start deferred
    /// while the app was in the background and keeps `staleDate` fresh.
    pub fn tick(&self, snapshot: &AgentStatusSnapshot, language: &str) {
        self.apply_inner(snapshot, language, Utc::now(), true);
    }

    /// End any Activity and forget lifecycle state (app shutdown / feature
    /// disabled).
    pub fn shutdown(&self) {
        if self.host.availability() >= AVAILABILITY_SYSTEM_DISABLED {
            let _ = self.host.end(None, 0.0);
        }
        self.reset(&mut self.lock());
    }

    fn reset(&self, inner: &mut Inner) {
        inner.last_signature = None;
        inner.last_synced_at = None;
        inner.active_signature.clear();
        inner.seen_active = false;
        inner.suppressed_signature = None;
    }

    fn apply_inner(
        &self,
        snapshot: &AgentStatusSnapshot,
        language: &str,
        now: DateTime<Utc>,
        is_tick: bool,
    ) {
        // Read host queries before taking the lifecycle lock. `app_active` can
        // perform a main-thread hop on macOS, so calling it while holding the
        // mutex the UI thread needs (through the status command) could deadlock.
        let availability = self.host.availability();
        let active_count = self.host.active_count();
        let app_active = self.host.app_active();
        let mut inner = self.lock();

        if inner.safe_mode || !inner.enabled || availability < AVAILABILITY_READY {
            // Turning the feature off ends immediately. When the OS disabled
            // Live Activities, end as well so re-enabling starts cleanly. Avoid
            // asking Swift to end on every tick while nothing was ever shown.
            let has_activity =
                inner.last_signature.is_some() || inner.seen_active || active_count > 0;
            if availability >= AVAILABILITY_SYSTEM_DISABLED && has_activity {
                let _ = self.host.end(None, 0.0);
            }
            self.reset(&mut inner);
            return;
        }

        let Some(content) = build_active_content(snapshot, language, now, inner.show_details)
        else {
            // No active runs: end the aggregate Activity (with a brief final
            // presentation when a run just finished) and clear lifecycle state.
            if inner.last_signature.is_some() || inner.seen_active || active_count > 0 {
                let final_json = build_final_content(snapshot, language, now, inner.show_details)
                    .and_then(|state| serde_json::to_string(&state).ok());
                let _ = self.host.end(final_json.as_deref(), FINAL_DISMISS_SECONDS);
            }
            self.reset(&mut inner);
            return;
        };

        let signature = snapshot
            .runs
            .iter()
            .map(|run| run.run_id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        if signature != inner.active_signature {
            let changed = !inner.active_signature.is_empty();
            inner.active_signature = signature.clone();
            inner.seen_active = false;
            inner.last_signature = None;
            if changed && inner.suppressed_signature.as_deref() != Some(signature.as_str()) {
                // A new Run appeared (or the set changed); allow a fresh start.
                inner.suppressed_signature = None;
            }
        }
        if inner.suppressed_signature.as_deref() == Some(signature.as_str()) {
            return;
        }

        if active_count > 0 {
            inner.seen_active = true;
            inner.suppressed_signature = None;
        } else if inner.seen_active {
            // We observed an active Activity for this run set and it vanished
            // without us ending it: the user or the system dismissed it. Do not
            // recreate it until the active run set changes.
            inner.seen_active = false;
            inner.last_signature = None;
            inner.suppressed_signature = Some(signature);
            tracing::info!(
                "Live Activity was dismissed; waiting for a new run before showing it again"
            );
            return;
        }

        let Ok(json) = serde_json::to_string(&content) else {
            tracing::warn!("could not serialize Live Activity content");
            return;
        };
        let state_changed = inner.last_signature.as_deref() != Some(json.as_str());
        let refresh_due = inner
            .last_synced_at
            .map(|at| at.elapsed() >= REFRESH_INTERVAL)
            .unwrap_or(true);
        let needs_start = active_count == 0;
        if !(state_changed || needs_start || (is_tick && refresh_due)) {
            return;
        }
        if needs_start && !app_active {
            // Activity.request requires the app to be in the foreground. Leave
            // last_signature unset so the next tick or activation retries; the
            // status watcher already retries every 15 seconds.
            inner.last_signature = None;
            return;
        }

        let result = self.host.sync(&json, STALE_SECONDS);
        if result == 0 {
            inner.last_signature = Some(json);
            inner.last_synced_at = Some(Instant::now());
        } else {
            tracing::warn!(result, "could not hand Live Activity state to ActivityKit");
        }
    }
}

/// Register the manager with Tauri. Called once from `setup`.
pub fn install<R: Runtime>(app: &AppHandle<R>, enabled: bool, show_details: bool) {
    let manager = LiveActivityManager::new(host::default_host(), enabled, crate::safe_mode());
    manager.set_show_details(show_details);
    app.manage(manager);
}

/// Project the current snapshot through the manager.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let Some(manager) = app.try_state::<LiveActivityManager>() else {
        return;
    };
    let Some(status) = app.try_state::<crate::agent_status::AgentStatusState>() else {
        return;
    };
    manager.apply(&status.snapshot(), &status.language());
}

/// Periodic retry/refresh from the agent-status watcher.
pub fn tick<R: Runtime>(app: &AppHandle<R>) {
    let Some(manager) = app.try_state::<LiveActivityManager>() else {
        return;
    };
    let Some(status) = app.try_state::<crate::agent_status::AgentStatusState>() else {
        return;
    };
    manager.tick(&status.snapshot(), &status.language());
}

/// Retry a deferred start when a window gains focus.
pub fn on_app_active<R: Runtime>(app: &AppHandle<R>) {
    refresh(app);
}

/// Apply settings changes and update the activity immediately.
pub fn configure<R: Runtime>(app: &AppHandle<R>, enabled: bool, show_details: bool) {
    if let Some(manager) = app.try_state::<LiveActivityManager>() {
        manager.set_enabled(enabled);
        manager.set_show_details(show_details);
    }
    refresh(app);
}

/// Status for the Settings pane.
pub fn status<R: Runtime>(app: &AppHandle<R>) -> LiveActivityStatus {
    match app.try_state::<LiveActivityManager>() {
        Some(manager) => manager.status(),
        None => LiveActivityStatus {
            supported: false,
            authorized: false,
            enabled: false,
            active: false,
            reason: Some("unavailable".to_string()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mixd_core::agent_status::{AgentPhase, AgentRunProgress};
    use std::sync::atomic::{AtomicI32, Ordering};
    use uuid::Uuid;

    #[derive(Default)]
    struct FakeHost {
        availability: AtomicI32,
        app_active: AtomicI32,
        active_count: AtomicI32,
        sync_calls: Mutex<Vec<String>>,
        end_calls: Mutex<Vec<(Option<String>, f64)>>,
    }

    impl FakeHost {
        fn new(availability: i32, app_active: bool) -> Self {
            Self {
                availability: AtomicI32::new(availability),
                app_active: AtomicI32::new(if app_active { 1 } else { 0 }),
                active_count: AtomicI32::new(0),
                sync_calls: Mutex::new(Vec::new()),
                end_calls: Mutex::new(Vec::new()),
            }
        }

        fn set_active(&self, active: bool) {
            self.active_count
                .store(if active { 1 } else { 0 }, Ordering::SeqCst);
        }

        fn sync_count(&self) -> usize {
            self.sync_calls.lock().unwrap().len()
        }

        fn last_sync(&self) -> Option<RunActivityContent> {
            self.sync_calls
                .lock()
                .unwrap()
                .last()
                .and_then(|raw| serde_json::from_str(raw).ok())
        }
    }

    impl ActivityHost for FakeHost {
        fn availability(&self) -> i32 {
            self.availability.load(Ordering::SeqCst)
        }
        fn active_count(&self) -> i32 {
            self.active_count.load(Ordering::SeqCst)
        }
        fn app_active(&self) -> bool {
            self.app_active.load(Ordering::SeqCst) != 0
        }
        fn sync(&self, state_json: &str, _stale_seconds: f64) -> i32 {
            self.sync_calls.lock().unwrap().push(state_json.to_string());
            self.active_count.store(1, Ordering::SeqCst);
            0
        }
        fn end(&self, state_json: Option<&str>, dismissal_seconds: f64) -> i32 {
            self.end_calls
                .lock()
                .unwrap()
                .push((state_json.map(str::to_string), dismissal_seconds));
            self.active_count.store(0, Ordering::SeqCst);
            0
        }
    }

    fn run(phase: AgentPhase) -> AgentRunProgress {
        AgentRunProgress {
            run_id: Uuid::new_v4(),
            conversation_id: Some(Uuid::new_v4()),
            title: "Fix the parser".to_string(),
            mode: "agent".to_string(),
            phase,
            ..AgentRunProgress::default()
        }
    }

    fn snapshot(runs: Vec<AgentRunProgress>) -> AgentStatusSnapshot {
        let attention_count = runs
            .iter()
            .filter(|run| run.phase.needs_attention())
            .count();
        let running_count = runs.len() - attention_count;
        AgentStatusSnapshot {
            generated_at: Utc::now(),
            runs,
            running_count,
            attention_count,
            ..AgentStatusSnapshot::default()
        }
    }

    #[test]
    fn starts_updates_and_ends_one_aggregate_activity() {
        let host = std::sync::Arc::new(FakeHost::new(2, true));
        let manager = LiveActivityManager::new(host.clone(), true, false);
        let active = run(AgentPhase::RunningTool);
        let run_id = active.run_id.to_string();

        manager.apply(&snapshot(vec![active.clone()]), "en");
        assert_eq!(host.sync_count(), 1);
        let content = host.last_sync().unwrap();
        assert_eq!(content.runs.len(), 1);
        assert_eq!(content.primary_run_id.as_deref(), Some(run_id.as_str()));
        assert_eq!(content.running_count, 1);

        // The same snapshot does not trigger another update.
        manager.apply(&snapshot(vec![active.clone()]), "en");
        assert_eq!(host.sync_count(), 1);

        // A phase change updates in place.
        let mut waiting = active.clone();
        waiting.phase = AgentPhase::WaitingApproval;
        waiting.pending_approval = Some(Default::default());
        manager.apply(&snapshot(vec![waiting]), "en");
        assert_eq!(host.sync_count(), 2);
        let content = host.last_sync().unwrap();
        assert_eq!(content.attention_count, 1);
        assert_eq!(content.runs[0].phase, "waiting_approval");

        // Going idle ends with a final content state and a short dismissal.
        let mut recent = run(AgentPhase::Completed);
        recent.title = "Done".to_string();
        let idle = AgentStatusSnapshot {
            recent: vec![recent],
            recent_count: 1,
            ..AgentStatusSnapshot::default()
        };
        manager.apply(&idle, "en");
        let ends = host.end_calls.lock().unwrap();
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0].1, FINAL_DISMISS_SECONDS);
        let final_state: RunActivityContent =
            serde_json::from_str(ends[0].0.as_deref().unwrap()).unwrap();
        assert_eq!(final_state.runs[0].phase, "completed");
    }

    #[test]
    fn feature_off_never_starts_and_ends_existing_activity_once() {
        let host = std::sync::Arc::new(FakeHost::new(2, true));
        let manager = LiveActivityManager::new(host.clone(), false, false);
        manager.apply(&snapshot(vec![run(AgentPhase::Thinking)]), "ja");
        assert_eq!(host.sync_count(), 0);
        assert_eq!(
            host.end_calls.lock().unwrap().len(),
            0,
            "nothing was showing, so there is nothing to end"
        );
        let status = manager.status();
        assert!(status.supported);
        assert_eq!(status.reason.as_deref(), Some("disabled"));

        // An Activity left over from a previous launch is ended once, not on
        // every subsequent status tick while the feature stays disabled.
        host.set_active(true);
        manager.tick(&snapshot(vec![run(AgentPhase::Thinking)]), "ja");
        manager.tick(&snapshot(vec![run(AgentPhase::Thinking)]), "ja");
        assert_eq!(host.end_calls.lock().unwrap().len(), 1);

        manager.set_enabled(true);
        manager.apply(&snapshot(vec![run(AgentPhase::Thinking)]), "ja");
        assert_eq!(host.sync_count(), 1);
    }

    #[test]
    fn start_is_deferred_until_the_app_is_active() {
        let host = std::sync::Arc::new(FakeHost::new(2, false));
        let manager = LiveActivityManager::new(host.clone(), true, false);
        let snap = snapshot(vec![run(AgentPhase::Thinking)]);
        manager.apply(&snap, "en");
        assert_eq!(host.sync_count(), 0);

        host.app_active.store(1, Ordering::SeqCst);
        manager.tick(&snap, "en");
        assert_eq!(host.sync_count(), 1);
    }

    #[test]
    fn unsupported_or_system_disabled_does_not_call_activitykit() {
        for availability in [-1, 0, 1] {
            let host = std::sync::Arc::new(FakeHost::new(availability, true));
            let manager = LiveActivityManager::new(host.clone(), true, false);
            manager.apply(&snapshot(vec![run(AgentPhase::Generating)]), "en");
            assert_eq!(host.sync_count(), 0, "availability {availability}");
            let status = manager.status();
            assert_eq!(status.supported, availability >= 1);
            assert_eq!(status.authorized, availability == 2);
            assert!(status.reason.is_some());
        }
    }

    #[test]
    fn dismissed_activity_is_not_recreated_until_the_run_set_changes() {
        let host = std::sync::Arc::new(FakeHost::new(2, true));
        let manager = LiveActivityManager::new(host.clone(), true, false);
        let first = run(AgentPhase::RunningTool);
        let snap = snapshot(vec![first.clone()]);
        manager.apply(&snap, "en");
        assert_eq!(host.sync_count(), 1);

        // Observe the active activity, then simulate the user dismissing it.
        manager.tick(&snap, "en");
        host.set_active(false);
        manager.tick(&snap, "en");
        assert_eq!(host.sync_count(), 1);

        // Still the same run: stay quiet.
        manager.apply(&snap, "en");
        manager.tick(&snap, "en");
        assert_eq!(host.sync_count(), 1);

        // A second run joins: the aggregate activity may start again.
        let second = run(AgentPhase::WaitingQuestion);
        manager.apply(&snapshot(vec![first, second]), "en");
        assert_eq!(host.sync_count(), 2);
    }

    #[test]
    fn safe_mode_reports_its_reason_and_never_starts() {
        let host = std::sync::Arc::new(FakeHost::new(2, true));
        let manager = LiveActivityManager::new(host.clone(), true, true);
        manager.apply(&snapshot(vec![run(AgentPhase::Queued)]), "en");
        assert_eq!(host.sync_count(), 0);
        let status = manager.status();
        assert!(!status.enabled);
        assert_eq!(status.reason.as_deref(), Some("safe_mode"));
    }
}
