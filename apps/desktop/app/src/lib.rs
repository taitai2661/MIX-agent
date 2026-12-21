//! MIX-agent Desktop application library.

pub mod agent_status;
pub mod autostart;
pub mod cli;
pub mod commands;
pub mod deep_link;
pub mod diff;
pub mod embedding;
pub mod error;
pub mod headless;
pub mod http;
pub mod live_activity;
pub mod local_runtime;
pub mod menu;
pub mod path_grants;
pub mod push;
pub mod run_events;
pub mod scheduler;
pub mod serve;
pub mod spotlight;
pub mod tray;
pub mod tray_icons;
pub mod tray_panel;
pub mod webview_browser;
pub mod window;
pub mod workspace_baseline;
pub mod worktree;

use mixd_browser::BrowserHost as _;
use mixd_core::runs::engine::{ProviderRegistry, RunEngine};
use mixd_mcp::McpHost;
use mixd_providers::{
    anthropic::AnthropicProvider, chatgpt::ChatGptProvider, gemini::GeminiProvider,
    openai::OpenAiProvider, preset as preset_catalog, Provider,
};
use mixd_storage::{SecretStore, Storage};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{Emitter, Manager};

/// Emitted when the user asked to quit while Runs are still active. The
/// WebView owns the confirmation dialog; Rust must not silently kill a live
/// coding task (or a scheduled job) just because the menu item was clicked.
pub const EVT_QUIT_BLOCKED: &str = "app://quit-blocked";

/// Set only by an explicit "stop the runs and quit" decision (or a restart
/// requested by the updater/relaunch path). Without it every `app.exit`
/// would re-enter the same guard.
static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
/// `--safe-mode`: start without MCP servers, the browser Tool, scheduled jobs,
/// Spotlight indexing or local-runtime auto-start. Recovery path for a bad
/// server/config that would otherwise make the app unusable at launch.
static SAFE_MODE: AtomicBool = AtomicBool::new(false);

pub fn set_safe_mode(enabled: bool) {
    SAFE_MODE.store(enabled, Ordering::SeqCst);
}

pub fn safe_mode() -> bool {
    SAFE_MODE.load(Ordering::SeqCst)
}

async fn count_active_runs(pool: &sqlx::SqlitePool) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM runs WHERE status IN \
         ('queued','running','waiting_approval','budget_extension_pending')",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(0)
}

/// Let the next `ExitRequested` pass through the guard.
///
/// The command that stops live Runs calls this immediately before `exit(0)`.
pub fn allow_exit() {
    ALLOW_EXIT.store(true, Ordering::SeqCst);
}

/// Run the A5 startup checks exactly once per process: apply the policy file's
/// retention window and verify the audit chain when `[audit] verify_on_startup`
/// requests it.
///
/// A broken chain must not be a silent `tracing::warn!` in a file the user never
/// opens: the error is logged *and* kept in the Diagnostics warning channel so
/// the UI can show it after the WebView mounts. The check is intentionally
/// best-effort — it never blocks startup with an error — but it is wired into
/// both real startup paths (`main` before the Tauri app, and `serve::execute`
/// right after `Storage::open`).
pub(crate) async fn verify_startup_security(
    pool: &sqlx::Pool<sqlx::Sqlite>,
    data_dir: &std::path::Path,
) {
    static STARTUP_CHECK_DONE: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if STARTUP_CHECK_DONE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    run_startup_security_check(pool, data_dir).await;
}

/// GUI entry-point hook. Called from `main` before the Tauri builder starts so
/// a tampered audit trail is reported even if the WebView never appears.
///
/// A missing policy file means no check was requested, so the database is not
/// opened a second time. A present file gets the real `Storage::open` (matching
/// the app's own path) followed by the check; the storage handle is dropped
/// before `run()` opens the app's instance.
pub fn run_startup_security_check_blocking() {
    let data_dir = cli::data_dir();
    if !mixd_storage::policy::policy_path(&data_dir).is_file() {
        return;
    }
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            tracing::error!(%err, "could not start the startup audit-check runtime");
            return;
        }
    };
    runtime.block_on(async {
        match mixd_storage::Storage::open(&data_dir).await {
            Ok(storage) => {
                verify_startup_security(storage.pool(), &data_dir).await;
            }
            Err(err) => {
                let message = format!(
                    "Audit chain could not be verified at startup because storage failed to open: \
                     {err}. Check the data directory permissions and the log file."
                );
                commands::diagnostics::record_startup_warning(message);
            }
        }
    });
}

/// The check itself, without the once-per-process guard. Kept separate so the
/// wiring can be tested even when another test has already consumed the guard.
async fn run_startup_security_check(pool: &sqlx::Pool<sqlx::Sqlite>, data_dir: &std::path::Path) {
    let report =
        mixd_storage::policy::verify_on_startup(pool, &mixd_storage::policy::policy_path(data_dir))
            .await;
    if let Some(reason) = report.failure {
        let message = format!(
            "Audit log verification failed at startup: {reason}. \
             The audit trail may have been altered; export diagnostics and review the log."
        );
        commands::diagnostics::record_startup_warning(message);
    }
}

/// Ask the app to quit, but give the user a chance to see what would be lost.
///
/// Called by the tray (and any future native menu item that bypasses
/// `ExitRequested`). The menu's predefined Quit still goes through the run
/// loop, which applies the same guard.
pub fn request_quit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let active = app
        .try_state::<AppState>()
        .map(|state| tauri::async_runtime::block_on(count_active_runs(state.storage.pool())))
        .unwrap_or(0);
    if active > 0 && !ALLOW_EXIT.load(Ordering::SeqCst) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = app.emit(EVT_QUIT_BLOCKED, serde_json::json!({ "count": active }));
        return;
    }
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    app.exit(0);
}

mod adapters;
mod app_run;
mod providers;
mod startup;
mod state;
#[cfg(test)]
mod startup_security_tests {
    use super::*;

    /// The startup wiring must turn a tampered chain into a visible warning,
    /// not just a log line nobody reads. Mirrors the storage-layer tamper test
    /// and exercises the app-level hook as well.
    #[tokio::test]
    async fn tampered_audit_chain_reaches_the_diagnostics_channel() {
        let dir = std::env::temp_dir().join(format!("mixd-startup-audit-{}", uuid::Uuid::new_v4()));
        let storage = mixd_storage::Storage::open(&dir)
            .await
            .expect("open storage");
        mixd_storage::audit::append_entry(
            storage.pool(),
            mixd_storage::records::SINGLE_USER_ID,
            "run",
            "call",
            None,
            "terminal",
            &serde_json::json!({}),
            "succeeded",
        )
        .await
        .expect("append audit entry");
        // Bypass the append-only guard so verification has something to find.
        sqlx::query("DROP TRIGGER audit_log_no_update")
            .execute(storage.pool())
            .await
            .expect("drop guard");
        sqlx::query("UPDATE audit_log SET entry_hash = 'tampered'")
            .execute(storage.pool())
            .await
            .expect("tamper");
        let policy_dir = dir.join(".mix");
        std::fs::create_dir_all(&policy_dir).expect("create .mix");
        std::fs::write(
            policy_dir.join("policy.toml"),
            "version = 1\n[audit]\nverify_on_startup = true\n",
        )
        .expect("write policy");

        run_startup_security_check(storage.pool(), &dir).await;
        assert!(
            commands::diagnostics::startup_warnings()
                .iter()
                .any(|warning| warning.contains("Audit log verification failed")),
            "a failed startup check must be visible in Diagnostics"
        );

        drop(storage);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
#[cfg(test)]
mod tests;

/// Tiny local re-export so the bridges can name the trait without another
/// workspace dependency.
mod async_trait_impl {
    pub use async_trait::async_trait;
}

pub use worktree::cleanup_stale_worktrees;
use worktree::{
    check_patch_applies, cleanup_delegate_worktree, collect_worktree_diff,
    prepare_delegate_worktree,
};

pub(crate) use adapters::*;
pub(crate) use providers::*;
pub(crate) use startup::*;
pub(crate) use state::{parent_model, refresh_registry};

pub use app_run::run;
pub use providers::{build_provider, register_adapter, resolve_provider_for_model};
pub use startup::APP_IDENTIFIER;
pub use state::{build_app_state, AppState};
