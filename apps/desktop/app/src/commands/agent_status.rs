//! Tauri commands for the agent status snapshot and tray panel.

use crate::agent_status::{AgentStatusState, OpenTarget};
use mixd_core::agent_status::AgentStatusSnapshot;
use tauri::{AppHandle, State};

/// Latest aggregate snapshot (active + recently finished Runs).
#[tauri::command]
pub fn agent_status_snapshot(state: State<'_, AgentStatusState>) -> AgentStatusSnapshot {
    state.snapshot()
}

/// Bring the main window forward, optionally navigated to a Run.
#[tauri::command]
pub fn agent_status_open_run(
    app: AppHandle,
    state: State<'_, AgentStatusState>,
    run_id: Option<String>,
) -> Result<(), String> {
    let target = match run_id {
        Some(raw) => {
            let id = uuid::Uuid::parse_str(&raw).map_err(|_| "invalid run id".to_string())?;
            state
                .target_for_run(id)
                .ok_or_else(|| format!("run is no longer active: {raw}"))?
        }
        None => OpenTarget::default(),
    };
    crate::agent_status::open_target(&app, target);
    Ok(())
}

/// Drain a navigation request that arrived before the main WebView mounted.
#[tauri::command]
pub fn agent_status_take_pending_open(state: State<'_, AgentStatusState>) -> Option<OpenTarget> {
    state.take_pending_open()
}

/// Hide the tray popover (Escape key or after choosing an action).
#[tauri::command]
pub fn agent_status_hide_panel(app: AppHandle) {
    crate::tray_panel::hide(&app);
}
