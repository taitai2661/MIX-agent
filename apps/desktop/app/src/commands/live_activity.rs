//! macOS Live Activities status command for the Settings pane.

use crate::live_activity::LiveActivityStatus;
use tauri::AppHandle;

#[tauri::command]
pub async fn live_activity_status(app: AppHandle) -> LiveActivityStatus {
    crate::live_activity::status(&app)
}
