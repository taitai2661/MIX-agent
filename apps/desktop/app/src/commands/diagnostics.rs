use crate::AppState;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::State;

/// Warnings discovered before an `AppState` existed (notably by the startup
/// audit-chain check). They are kept here rather than in a Tauri event because
/// the WebView may not be listening yet at startup; the Diagnostics pane reads
/// them on demand and the log records the same message at error level.
static STARTUP_WARNINGS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Record a startup warning so it is visible in Diagnostics even when the
/// WebView was not mounted when the problem was found.
pub(crate) fn record_startup_warning(message: impl Into<String>) {
    let message = message.into();
    tracing::error!(%message, "startup warning");
    match STARTUP_WARNINGS.lock() {
        Ok(mut warnings) => warnings.push(message),
        Err(poisoned) => poisoned.into_inner().push(message),
    }
}

/// Snapshot of the warnings recorded so far, oldest first.
pub(crate) fn startup_warnings() -> Vec<String> {
    match STARTUP_WARNINGS.lock() {
        Ok(warnings) => warnings.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

/// Payload sent by the WebView when a React error boundary catches a render
/// exception. Everything is optional: a crash can happen before a route or a
/// conversation has been selected, and a `stringify` failure can leave no
/// stack behind.
#[derive(Debug, Deserialize)]
pub struct UiErrorInput {
    pub component: Option<String>,
    pub message: Option<String>,
    pub stack: Option<String>,
    pub route: Option<String>,
    pub conversation_id: Option<String>,
}

// Bounds keep one malformed page from writing megabytes into the log file that
// `export_diagnostics` tails into the support bundle.
const MAX_COMPONENT_LEN: usize = 120;
const MAX_MESSAGE_LEN: usize = 2_000;
const MAX_STACK_LEN: usize = 8_000;
const MAX_CONTEXT_LEN: usize = 200;

/// Drop text that looks like a credential before it reaches the log file.
///
/// Canonical masking lives in `mixd_core::redact::redact_secrets`; tool payload
/// masking uses the richer `mixd_tools::redact::redact_text`.
pub(crate) fn redact_for_log(value: Option<&str>, limit: usize) -> String {
    mixd_core::redact::redact_for_log(value, limit)
}

/// Log a WebView exception through `tracing` so it lands in the same rolling
/// file the support bundle exports. The visible fallback UI is owned by the
/// boundary; this command only makes the crash diagnosable after the fact.
///
/// The target makes these events greppable (`ui_error:`) and distinguishable
/// from the Rust-side diagnostics errors. It is always safe to call: logging
/// must never turn a recoverable render error into a second crash.
#[tauri::command]
pub fn report_ui_error(input: UiErrorInput) {
    let component = redact_for_log(input.component.as_deref(), MAX_COMPONENT_LEN);
    let message = redact_for_log(input.message.as_deref(), MAX_MESSAGE_LEN);
    let stack = redact_for_log(input.stack.as_deref(), MAX_STACK_LEN);
    let route = redact_for_log(input.route.as_deref(), MAX_CONTEXT_LEN);
    let conversation_id = redact_for_log(input.conversation_id.as_deref(), MAX_CONTEXT_LEN);
    tracing::error!(
        target: "ui_error",
        component = %component,
        stack = %stack,
        route = %route,
        conversation_id = %conversation_id,
        %message
    );
}

#[derive(Serialize)]
pub struct DiagnosticsReport {
    pub data_dir: String,
    pub db_ok: bool,
    pub secrets_ok: bool,
    pub engine_ok: bool,
    pub provider_count: u32,
    pub model_count: u32,
    pub memory_count: u32,
    pub skill_count: u32,
    pub active_runs: u32,
    /// `Some(true)` when the Keychain holds a usable DB master key,
    /// `Some(false)` when it does not (one will be minted at first use),
    /// `None` when the Keychain refused to answer.
    pub db_key_present: Option<bool>,
    /// True only when the database file's header is *recognised* as an
    /// encrypted codec. Plain SQLite and unknown/corrupt headers are `false`:
    /// a non-SQLite header alone is not proof of encryption. Today the
    /// storage layer opens vanilla SQLite, so existing installs report
    /// `false`; the field is wired to `Storage::encryption_status()` so it
    /// flips when the SQLCipher migration lands.
    pub db_encrypted: bool,
    /// Startup problems (e.g. a failed audit-chain verification) found before
    /// the WebView existed. Additive: clients that do not know this key simply
    /// ignore it.
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[tauri::command]
pub async fn collect_diagnostics(
    state: State<'_, AppState>,
) -> Result<DiagnosticsReport, crate::error::CmdError> {
    collect_diagnostics_for(state.inner()).await
}

pub async fn collect_diagnostics_for(
    state: &AppState,
) -> Result<DiagnosticsReport, crate::error::CmdError> {
    let pool = state.storage.pool();
    let data_dir = state.storage.data_dir().display().to_string();
    // These three used to be literal `true`, which made the pane report a
    // healthy app even when the database, the Keychain or the tool registry
    // were unavailable — exactly the situation the pane exists for.
    let db_ok = match sqlx::query_scalar::<_, i64>("SELECT 1")
        .fetch_one(pool)
        .await
    {
        Ok(_) => true,
        Err(err) => {
            tracing::error!(%err, "diagnostics: database probe failed");
            false
        }
    };
    let secrets_ok = match state.secrets.probe().await {
        Ok(()) => true,
        Err(err) => {
            tracing::error!(%err, "diagnostics: Keychain probe failed");
            false
        }
    };
    // The registry always answers; an empty list means the built-in tools
    // never loaded, which is what a "run works but calls nothing" report looks
    // like from the outside.
    let tool_count = state.engine.tool_specs().await.len();
    let engine_ok = tool_count > 0;
    if !engine_ok {
        tracing::error!("diagnostics: tool registry advertises no tools");
    }
    let providers: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providers")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    let models: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM models")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    let memories: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM memories")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    let skills: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM skills")
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    let active: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM runs WHERE status IN ('queued','running','waiting_approval','budget_extension_pending')")
        .fetch_one(pool).await.unwrap_or(0);
    let db_key_present = state.secrets.db_key_status().await;
    // SQLCipher passphrase is not wired into the connection yet, but report
    // the actual file header instead of a hardcoded literal. `Some(true)` is
    // the only encrypted state; `None` (corrupt/unknown) must not be shown as
    // encrypted in the diagnostics pane.
    let db_encrypted = state.storage.encryption_status() == Some(true);
    Ok(DiagnosticsReport {
        data_dir,
        db_ok,
        secrets_ok,
        engine_ok,
        provider_count: providers as u32,
        model_count: models as u32,
        memory_count: memories as u32,
        skill_count: skills as u32,
        active_runs: active as u32,
        db_key_present,
        db_encrypted,
        warnings: startup_warnings(),
    })
}

#[derive(Serialize)]
pub struct DiagnosticsExport {
    pub report: DiagnosticsReport,
    pub os: String,
    pub arch: String,
    pub app_version: String,
    pub recent_logs: String,
}

#[tauri::command]
pub async fn get_recent_logs(lines: Option<usize>) -> Result<String, crate::error::CmdError> {
    let limit = lines.unwrap_or(200).min(2000);
    let Some(dir) = dirs::data_dir().map(|base| base.join(crate::APP_IDENTIFIER)) else {
        return Ok("log directory not found".to_string());
    };
    if !dir.is_dir() {
        return Ok("no log directory exists yet".to_string());
    }

    // Directory scans and file reads are synchronous. Running them on the
    // blocking pool keeps a large/cold log file from stalling the Tauri async
    // runtime (and every other command queued behind it).
    tokio::task::spawn_blocking(move || read_recent_logs(&dir, limit))
        .await
        .map_err(crate::error::cmd_err_typed)
}

/// Read at most `limit` trailing lines, and at most `MAX_LOG_READ_BYTES` from
/// the end of the file: a multi-gigabyte log is not loaded just to show 200
/// lines.
fn read_recent_logs(dir: &std::path::Path, limit: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};

    const MAX_LOG_READ_BYTES: u64 = 2 * 1024 * 1024;

    let mut files = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("mix-agent.log") {
                        if let Ok(meta) = entry.metadata() {
                            if let Ok(modified) = meta.modified() {
                                files.push((modified, path));
                            }
                        }
                    }
                }
            }
        }
    }
    files.sort_by_key(|a| std::cmp::Reverse(a.0));
    let Some((_, latest_path)) = files.first() else {
        return "no log file found".to_string();
    };

    let mut file = match std::fs::File::open(latest_path) {
        Ok(file) => file,
        Err(e) => return format!("could not read log file: {e}"),
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(MAX_LOG_READ_BYTES);
    if start > 0 {
        if let Err(e) = file.seek(SeekFrom::Start(start)) {
            return format!("could not read log file: {e}");
        }
    }
    let mut bytes = Vec::new();
    if let Err(e) = file.read_to_end(&mut bytes) {
        return format!("could not read log file: {e}");
    }
    let content = String::from_utf8_lossy(&bytes);
    let all_lines: Vec<&str> = content.lines().collect();
    let start = all_lines.len().saturating_sub(limit);
    all_lines[start..].join("\n")
}

#[tauri::command]
pub async fn export_diagnostics(state: State<'_, AppState>) -> Result<DiagnosticsExport, String> {
    export_diagnostics_for(state.inner()).await
}

pub async fn export_diagnostics_for(state: &AppState) -> Result<DiagnosticsExport, String> {
    let report = collect_diagnostics_for(state).await?;
    let recent_logs = get_recent_logs(Some(300)).await.unwrap_or_default();
    Ok(DiagnosticsExport {
        report,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        recent_logs,
    })
}

/// A single zip a support request can attach: the JSON report, the log tail,
/// and a short note explaining what is (and is not) inside.
///
/// The JSON export already existed, but asking a user to find the log file and
/// attach two downloads is friction at exactly the moment they are frustrated.
/// Provider keys live in the OS secret store and are not included; the settings
/// document is omitted entirely rather than relying on a redactor to catch a
/// future field.
#[tauri::command]
pub async fn diagnostics_bundle(state: State<'_, AppState>) -> Result<String, String> {
    use base64::Engine as _;

    let exported = export_diagnostics_for(state.inner()).await?;
    let report = serde_json::to_vec_pretty(&exported)
        .map_err(|err| format!("could not serialise diagnostics: {err}"))?;
    let readme = format!(
        "MIX-agent Desktop diagnostics bundle\n\
         Version: {}\nOS: {} ({})\n\n\
         Contents:\n\
         - diagnostics.json  machine-readable report and 300-line log tail\n\
         - recent.log        the same log tail as a plain text file\n\
         - schema.txt        SQLite schema version\n\n\
         Secrets (provider API keys, OAuth tokens) are stored in the OS \
         credential store and are deliberately absent. Settings are not \
         included. Review recent.log before sharing if your workspace paths \
         are sensitive.\n",
        exported.app_version, exported.os, exported.arch
    );
    let logs = exported.recent_logs.clone().into_bytes();
    let mut entries: Vec<(String, Vec<u8>)> = vec![
        ("diagnostics.json".to_string(), report),
        ("recent.log".to_string(), logs),
        ("README.txt".to_string(), readme.into_bytes()),
    ];
    if let Ok(version) = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
        .fetch_one(state.storage.pool())
        .await
    {
        entries.push((
            "schema.txt".to_string(),
            format!("user_version={version}\n").into_bytes(),
        ));
    }
    let bytes = crate::commands::zip_util::write_zip(&entries)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt;
    use std::sync::Arc;
    use tracing::field::{Field, Visit};
    use tracing_subscriber::layer::{Context, Layer, SubscriberExt};

    #[test]
    fn startup_warnings_are_retained_for_the_diagnostics_pane() {
        let marker = format!("test-warning-{}", uuid::Uuid::new_v4());
        record_startup_warning(marker.clone());
        assert!(
            startup_warnings().contains(&marker),
            "a startup problem must stay visible after the WebView mounts"
        );
    }

    #[test]
    fn redaction_removes_credentials_and_bounds_field_length() {
        let redacted = redact_for_log(
            Some("GET https://user:hunter2@example.com failed api_key=sk-secret123 Bearer abc.def.ghi sk-live-999"),
            400,
        );
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("sk-secret123"));
        assert!(!redacted.contains("abc.def.ghi"));
        assert!(!redacted.contains("sk-live-999"));
        assert!(redacted.contains("[REDACTED]"));
        assert_eq!(
            redact_for_log(Some(&"x".repeat(100)), 10).chars().count(),
            10
        );
    }

    #[derive(Default)]
    struct FieldCapture(Vec<String>);

    impl Visit for FieldCapture {
        fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
            self.0.push(format!("{}={value:?}", field.name()));
        }
    }

    struct EventCapture(Arc<Mutex<Vec<(String, String)>>>);

    impl<S: tracing::Subscriber> Layer<S> for EventCapture {
        fn on_event(&self, event: &tracing::Event<'_>, _ctx: Context<'_, S>) {
            let mut fields = FieldCapture::default();
            event.record(&mut fields);
            self.0
                .lock()
                .unwrap()
                .push((event.metadata().target().to_string(), fields.0.join(" ")));
        }
    }

    #[test]
    fn ui_error_event_is_structured_and_reaches_the_exported_log_tail() {
        let captured = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::registry().with(EventCapture(captured.clone()));
        tracing::subscriber::with_default(subscriber, || {
            report_ui_error(UiErrorInput {
                component: Some("Transcript".to_string()),
                message: Some("boom with api_key=sk-should-not-ship".to_string()),
                stack: Some("at render (http://localhost:5173/app.js:1:1)".to_string()),
                route: Some("chat".to_string()),
                conversation_id: Some("conv-123".to_string()),
            });
        });

        let events = captured.lock().unwrap();
        let (_target, fields) = events
            .iter()
            .find(|(target, _)| target == "ui_error")
            .expect("the boundary must emit a structured tracing event");
        for expected in [
            "component=",
            "message=",
            "stack=",
            "route=",
            "conversation_id=",
        ] {
            assert!(fields.contains(expected), "missing {expected} in {fields}");
        }
        assert!(fields.contains("Transcript"));
        assert!(fields.contains("conv-123"));
        assert!(!fields.contains("sk-should-not-ship"));

        // `export_diagnostics` tails `mix-agent.log` from the app-data dir. A
        // line shaped like the event above must survive that collection path,
        // otherwise the crash still never reaches the support bundle.
        let line = format!("2026-11-30T00:00:00.000Z ERROR ui_error: {fields}");
        let dir = std::env::temp_dir().join(format!("mix-agent-ui-error-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("mix-agent.log.2026-11-30");
        std::fs::write(&log, format!("{line}\n")).unwrap();
        let tail = read_recent_logs(&dir, 300);
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(tail.contains("ui_error:"), "bundle log tail: {tail}");
        assert!(tail.contains("component="), "bundle log tail: {tail}");
    }
}
