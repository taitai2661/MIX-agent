//! Tauri 2 binary entry point.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = mix_agent_desktop::cli::run_if_requested() {
        std::process::exit(code);
    }
    // GUI startup: verify the audit chain before the window exists. Failures
    // are recorded as Diagnostics warnings rather than aborting the app.
    mix_agent_desktop::run_startup_security_check_blocking();
    mix_agent_desktop::run();
}
