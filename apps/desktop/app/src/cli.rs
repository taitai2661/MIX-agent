//! Headless command surface.
//!
//! The Tauri bundle already declared a `doctor` subcommand and a `--verbose`
//! flag, but nothing read the parsed CLI: launching the binary with those
//! arguments just opened the window. This module handles the small set of
//! commands that must work before the WebView starts, so the same installer can
//! be used from a terminal or a support script.
//!
//! `run` / `exec` (a full headless agent) are intentionally not here yet: they
//! need the provider → tool registry → engine wiring that `build_app_state`
//! owns, and shipping a half-wired runner would be worse than no runner.

use std::path::{Path, PathBuf};

use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

/// Handle `--version`, `--help`, and `--doctor`.
///
/// Returns `Some(exit_code)` when the process should exit, `None` when the GUI
/// should start normally. Unknown arguments (including macOS' Finder `-psn_*`)
/// are ignored so double-clicking the app still works.
pub fn run_if_requested() -> Option<i32> {
    // The headless runner owns the `run` subcommand; the serve bridge owns
    // `serve`; everything below is the pre-WebView diagnostic surface.
    if let Some(code) = crate::headless::run_if_requested() {
        return Some(code);
    }
    if let Some(code) = crate::serve::serve_if_requested() {
        return Some(code);
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--version" || arg == "-V") {
        println!("MIX-agent Desktop {}", env!("CARGO_PKG_VERSION"));
        return Some(0);
    }
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        print_help();
        return Some(0);
    }
    if args.iter().any(|arg| arg == "--safe-mode") {
        crate::set_safe_mode(true);
        eprintln!(
            "MIX-agent Desktop: safe mode — MCP, browser, schedules and local-runtime auto-start are disabled"
        );
    }
    if args.iter().any(|arg| arg == "--doctor") {
        let json = args.iter().any(|arg| arg == "--json");
        return Some(run_doctor(json));
    }
    None
}

fn print_help() {
    println!(
        "MIX-agent Desktop {}\n\n\
         USAGE:\n    MIX-agent Desktop [--safe-mode] [--doctor [--json]] [--version] [--help]\n    mix-agent run --workspace <DIR> [OPTIONS] <PROMPT>\n\n\
         OPTIONS:\n\
         \x20   --safe-mode Start without MCP, the browser, schedules or local runtimes\n\
         \x20   --doctor    Check the data directory, database, keychain and log path\n\
         \x20   --json      Machine-readable doctor output\n\
         \x20   --version   Print the application version\n\
         \x20   --help      Show this help\n\n\
         With no arguments the desktop window starts normally.",
        env!("CARGO_PKG_VERSION")
    );
}

pub(crate) fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("MIX_DATA_DIR") {
        return PathBuf::from(dir);
    }
    dirs::data_dir()
        .map(|base| base.join(crate::APP_IDENTIFIER))
        .unwrap_or_else(|| std::env::temp_dir().join("mix-agent-desktop"))
}

/// Resolve the one canonical data directory and fail at startup when a
/// second, independent resolver disagrees with it.
///
/// `data_dir()` is the single source of truth shared by the GUI, the headless
/// `serve` bridge and the delegate-worktree pruner. Tauri's
/// `PathResolver::app_data_dir` used to be a *second* source of truth: with a
/// `MIX_DATA_DIR` override the GUI opened a different database than `serve`,
/// making `serve.lock` invisible and defeating the "live serve owns the runs"
/// reconciliation guard. The GUI now passes its resolver result here so a
/// divergence is a loud startup error instead of two silently split stores.
///
/// When `MIX_DATA_DIR` is set it is authoritative by design — that is the
/// whole point of the override — so only the implicit (no override) path is
/// cross-checked against Tauri's resolver.
pub(crate) fn verify_data_dir(tauri_data_dir: Option<&Path>) -> Result<PathBuf, String> {
    let canonical = data_dir();
    if std::env::var_os("MIX_DATA_DIR").is_none() {
        if let Some(tauri) = tauri_data_dir {
            if canonical != tauri {
                return Err(format!(
                    "data directory mismatch: the canonical resolver selected {} but Tauri selected {}. \
                     Refusing to start with two different databases; set MIX_DATA_DIR explicitly \
                     to override both.",
                    canonical.display(),
                    tauri.display()
                ));
            }
        }
    }
    Ok(canonical)
}

#[cfg(test)]
mod data_dir_tests {
    use super::*;

    #[test]
    fn an_explicit_override_is_authoritative() {
        // `verify_data_dir` must not reject a MIX_DATA_DIR override just because
        // a second resolver would have picked a different directory. The env
        // var is process-global, so this test is single-threaded by convention
        // (the suite never sets MIX_DATA_DIR elsewhere).
        if std::env::var_os("MIX_DATA_DIR").is_some() {
            return;
        }
        let canonical = data_dir();
        assert!(verify_data_dir(Some(canonical.as_path())).is_ok());
    }
}

fn run_doctor(json: bool) -> i32 {
    let data_dir = data_dir();
    let db_path = data_dir.join("mix-agent.db");
    let log_dir = dirs::data_dir()
        .map(|base| base.join(crate::APP_IDENTIFIER))
        .unwrap_or_else(|| data_dir.clone());

    let writable = check_writable(&data_dir);
    let db_exists = db_path.is_file();
    let db_size = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let (schema_version, quick_check, db_error, encrypted) = inspect_database(&db_path);
    let encryption_label = match encrypted {
        Some(true) => "encrypted",
        Some(false) => "plaintext",
        None => "unknown",
    };
    let secrets = inspect_secrets(&data_dir);
    let sandbox = inspect_sandbox();

    let ok = writable && db_error.is_none() && (!db_exists || quick_check.as_deref() == Some("ok"));

    if json {
        println!(
            "{}",
            serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "data_dir": data_dir.display().to_string(),
                "data_dir_writable": writable,
                "log_dir": log_dir.display().to_string(),
                "database": {
                    "path": db_path.display().to_string(),
                    "exists": db_exists,
                    "bytes": db_size,
                    "schema_version": schema_version,
                    "quick_check": quick_check,
                    "encrypted": encrypted,
                    "error": db_error,
                },
                "secrets": secrets,
                "sandbox": sandbox,
                "ok": ok,
            })
        );
    } else {
        println!("MIX-agent Desktop {}", env!("CARGO_PKG_VERSION"));
        println!(
            "data dir : {} ({})",
            data_dir.display(),
            if writable { "writable" } else { "NOT writable" }
        );
        println!("log dir  : {}", log_dir.display());
        match &db_error {
            Some(err) => println!(
                "database : {} (error: {err}, encryption: {encryption_label})",
                db_path.display()
            ),
            None if db_exists => println!(
                "database : {} ({db_size} bytes, schema v{}, quick_check: {}, encryption: {encryption_label})",
                db_path.display(),
                schema_version.unwrap_or(0),
                quick_check.as_deref().unwrap_or("not run")
            ),
            None => println!(
                "database : {} (not created yet, encryption: {encryption_label})",
                db_path.display()
            ),
        }
        println!(
            "secrets  : backend={} reachable={} db_key={}",
            secrets.backend,
            secrets.reachable,
            match secrets.db_key_present {
                Some(true) => "present",
                Some(false) => "missing",
                None => "unknown",
            }
        );
        println!(
            "sandbox  : enabled_by_default={} os_available={} escape_hatch={}{}",
            sandbox.enabled_by_default,
            sandbox.os_available,
            sandbox.escape_hatch,
            match sandbox.unavailable_reason {
                Some(reason) => format!(" (unavailable: {reason})"),
                None => String::new(),
            }
        );
        if sandbox.escape_hatch {
            println!(
                "           WARNING: MIXD_UNSANDBOXED_TERMINAL is set; \
                 terminal shells will start WITHOUT OS sandboxing."
            );
        }
        println!(
            "\n{}",
            if ok {
                "OK — the desktop app should be able to start."
            } else {
                "Problems found. See the lines above and the log directory."
            }
        );
    }

    if ok {
        0
    } else {
        1
    }
}

fn check_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".doctor-probe");
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(probe);
            true
        }
        Err(_) => false,
    }
}

/// Read-only database inspection. Doctor must never migrate or repair a
/// database it is diagnosing.
fn inspect_database(path: &Path) -> (Option<i64>, Option<String>, Option<String>, Option<bool>) {
    // Header-only: tri-state, so a corrupt file is reported as unknown rather
    // than being mistaken for an encrypted database.
    let encrypted = mixd_storage::db::is_encrypted_db(path);
    if !path.is_file() {
        return (None, None, None, encrypted);
    }
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            return (
                None,
                None,
                Some(format!("could not start runtime: {err}")),
                encrypted,
            )
        }
    };
    runtime.block_on(async {
        let options = SqliteConnectOptions::new().filename(path).read_only(true);
        let pool = match SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
        {
            Ok(pool) => pool,
            Err(err) => return (None, None, Some(err.to_string()), encrypted),
        };
        let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&pool)
            .await
            .ok();
        let checks = sqlx::query_scalar::<_, String>("PRAGMA quick_check")
            .fetch_all(&pool)
            .await;
        let (check, error) = match checks {
            Ok(rows) if rows.iter().all(|row| row == "ok") => (Some("ok".to_string()), None),
            Ok(rows) => (None, Some(rows.join("; "))),
            Err(err) => (None, Some(err.to_string())),
        };
        (version, check, error, encrypted)
    })
}

#[derive(serde::Serialize)]
struct SecretsReport {
    backend: &'static str,
    reachable: bool,
    db_key_present: Option<bool>,
}

/// Sandbox posture for the terminal tool. `--doctor` reports it because the
/// escape hatch is easy to leave set in a shell profile and otherwise only
/// shows up in the settings pane.
#[derive(serde::Serialize)]
struct SandboxReport {
    /// Whether a fresh shell would start under the OS sandbox: on for
    /// macOS/Linux when OS write confinement is available, off on Windows
    /// (opt-in) and off with the escape hatch. Sourced from the same helper
    /// as `TerminalTool::default()`.
    enabled_by_default: bool,
    /// Whether the platform sandbox mechanism exists on this machine.
    os_available: bool,
    /// `MIXD_UNSANDBOXED_TERMINAL` is set to a truthy value.
    escape_hatch: bool,
    unavailable_reason: Option<&'static str>,
}

fn inspect_sandbox() -> SandboxReport {
    SandboxReport {
        enabled_by_default: mixd_tools::terminal::sandbox_default_enabled(),
        os_available: mixd_tools::terminal::os_sandbox_available(),
        escape_hatch: mixd_tools::terminal::sandbox_escape_hatch_enabled(),
        unavailable_reason: mixd_tools::terminal::os_sandbox_unavailable_reason(),
    }
}

fn inspect_secrets(data_dir: &Path) -> SecretsReport {
    let backend = match std::env::var("MIX_SECRET_BACKEND").as_deref() {
        Ok("keychain") => "keychain",
        Ok("keychain-seed") => "keychain-seed",
        Ok("file") => "file",
        // macOS uses the file seed (with a one-time Keychain import) because
        // the app is ad-hoc signed; Windows keeps the Keychain-hybrid layout.
        _ if cfg!(target_os = "macos") => "file",
        _ if cfg!(target_os = "windows") => "keychain-seed",
        _ => "file",
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => {
            return SecretsReport {
                backend,
                reachable: false,
                db_key_present: None,
            }
        }
    };
    runtime.block_on(async {
        let store = mixd_storage::SecretStore::open(data_dir);
        let reachable = store.probe().await.is_ok();
        let db_key_present = store.db_key_status().await;
        SecretsReport {
            backend,
            reachable,
            db_key_present,
        }
    })
}
