//! Tray popover panel.
//!
//! A small, frameless WebView anchored to the tray icon. It hosts the rich
//! agent-status UI (progress, todo list, approval/question cards) while the
//! native tray menu stays available as the keyboard- and Linux-friendly
//! fallback. The window is created lazily on first open and reused, hidden on
//! blur / Escape, and never shown in the taskbar or window switcher.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    Position, Runtime, Size, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub const PANEL_LABEL: &str = "tray-panel";
const LOGICAL_WIDTH: f64 = 360.0;
const LOGICAL_HEIGHT: f64 = 480.0;
const EDGE_MARGIN: f64 = 8.0;
const GAP: f64 = 6.0;
/// A tray click that dismisses the focused panel arrives as blur-then-click.
/// Without this guard the same click would immediately reopen the panel.
const TOGGLE_BLUR_GUARD: Duration = Duration::from_millis(250);

static LAST_HIDDEN: Mutex<Option<Instant>> = Mutex::new(None);

fn mark_hidden() {
    if let Ok(mut guard) = LAST_HIDDEN.lock() {
        *guard = Some(Instant::now());
    }
}

/// Returns true when the panel was hidden just before this click (so the
/// click should simply leave it closed).
fn consume_just_hidden() -> bool {
    let Ok(mut guard) = LAST_HIDDEN.lock() else {
        return false;
    };
    match *guard {
        Some(at) if at.elapsed() <= TOGGLE_BLUR_GUARD => {
            *guard = None;
            true
        }
        _ => {
            *guard = None;
            false
        }
    }
}

fn ensure_panel<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        return Ok(window);
    }
    let mut builder = WebviewWindowBuilder::new(
        app,
        PANEL_LABEL,
        WebviewUrl::App("index.html?window=tray-panel".into()),
    )
    .title("MIX-agent Status")
    .inner_size(LOGICAL_WIDTH, LOGICAL_HEIGHT)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .accept_first_mouse(true);
    #[cfg(target_os = "macos")]
    {
        builder = builder.visible_on_all_workspaces(true);
    }
    let window = builder.build()?;

    let w = window.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(false) => {
            if w.is_visible().unwrap_or(false) {
                let _ = w.hide();
                mark_hidden();
            }
        }
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = w.hide();
        }
        _ => {}
    });
    Ok(window)
}

#[derive(Debug, Clone, Copy, Default)]
struct Anchor {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn anchor_physical(rect: tauri::Rect, scale: f64) -> Anchor {
    let (x, y) = match rect.position {
        Position::Physical(pos) => (pos.x as f64, pos.y as f64),
        Position::Logical(pos) => (pos.x * scale, pos.y * scale),
    };
    let (width, height) = match rect.size {
        Size::Physical(size) => (size.width as f64, size.height as f64),
        Size::Logical(size) => (size.width * scale, size.height * scale),
    };
    Anchor {
        x,
        y,
        width,
        height,
    }
}

/// Compute the panel's physical position/size for the monitor containing the
/// tray anchor (or, when no anchor is available, the primary monitor's tray
/// corner).
fn placement<R: Runtime>(
    app: &AppHandle<R>,
    anchor: Option<tauri::Rect>,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let monitor = anchor
        .and_then(|rect| {
            let scale = app
                .primary_monitor()
                .ok()
                .flatten()
                .map(|monitor| monitor.scale_factor())
                .unwrap_or(1.0);
            let a = anchor_physical(rect, scale);
            let cx = (a.x + a.width / 2.0) as i32;
            let cy = (a.y + a.height / 2.0) as i32;
            app.monitor_from_point(cx as f64, cy as f64).ok().flatten()
        })
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return (
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(LOGICAL_WIDTH as u32, LOGICAL_HEIGHT as u32),
        );
    };
    let scale = non_zero(monitor.scale_factor(), 1.0);
    let work = monitor.work_area();
    let work_x = work.position.x as f64;
    let work_y = work.position.y as f64;
    let work_w = work.size.width as f64;
    let work_h = work.size.height as f64;

    let width = (LOGICAL_WIDTH * scale).min((work_w - EDGE_MARGIN * 2.0).max(200.0));
    let height = (LOGICAL_HEIGHT * scale).min((work_h - EDGE_MARGIN * 2.0).max(200.0));

    let (target_x, target_y) = match anchor {
        Some(rect) => {
            let a = anchor_physical(rect, scale);
            let center_x = a.x + a.width / 2.0;
            let tray_is_bottom = (a.y + a.height / 2.0) > work_y + work_h / 2.0;
            let y = if tray_is_bottom {
                a.y - height - GAP * scale
            } else {
                (a.y + a.height + GAP * scale).max(work_y + EDGE_MARGIN * 0.5)
            };
            (center_x - width / 2.0, y)
        }
        None => {
            #[cfg(target_os = "macos")]
            let (x, y) = (work_x + work_w - width - EDGE_MARGIN, work_y + EDGE_MARGIN);
            #[cfg(not(target_os = "macos"))]
            let (x, y) = (
                work_x + work_w - width - EDGE_MARGIN,
                work_y + work_h - height - EDGE_MARGIN,
            );
            (x, y)
        }
    };

    let min_x = work_x + EDGE_MARGIN;
    let max_x = (work_x + work_w - width - EDGE_MARGIN).max(min_x);
    let min_y = work_y + EDGE_MARGIN * 0.5;
    let max_y = (work_y + work_h - height - EDGE_MARGIN).max(min_y);
    let x = target_x.clamp(min_x, max_x).round() as i32;
    let y = target_y.clamp(min_y, max_y).round() as i32;
    (
        PhysicalPosition::new(x, y),
        PhysicalSize::new(width.round() as u32, height.round() as u32),
    )
}

fn non_zero(value: f64, fallback: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        fallback
    }
}

/// Show the panel, anchored to the tray icon rect when the platform reports it.
pub fn show<R: Runtime>(app: &AppHandle<R>, anchor: Option<tauri::Rect>) {
    let window = match ensure_panel(app) {
        Ok(window) => window,
        Err(err) => {
            tracing::warn!(%err, "could not create the tray panel window");
            return;
        }
    };
    if let Ok(mut guard) = LAST_HIDDEN.lock() {
        *guard = None;
    }
    let (position, size) = placement(app, anchor);
    let _ = window.set_size(size);
    let _ = window.set_position(position);
    if let Err(err) = window.show() {
        tracing::warn!(%err, "could not show the tray panel");
        return;
    }
    let _ = window.set_focus();
    // Refresh the just-shown panel from the authoritative snapshot (its
    // WebView may have been hidden since the last change).
    if let Some(state) = app.try_state::<crate::agent_status::AgentStatusState>() {
        let _ = app.emit_to(
            PANEL_LABEL,
            crate::agent_status::EVT_STATUS_CHANGED,
            state.snapshot(),
        );
    }
}

/// Hide the panel if it exists.
pub fn hide<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        let _ = window.hide();
    }
}

/// Toggle visibility; a left click on the tray icon calls this.
pub fn toggle<R: Runtime>(app: &AppHandle<R>, anchor: Option<tauri::Rect>) {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            return;
        }
    }
    if consume_just_hidden() {
        return;
    }
    show(app, anchor);
}

/// Pre-create the hidden panel so the first tray click feels instant. Failures
/// are non-fatal: the panel will be created lazily on first use.
pub fn warm<R: Runtime>(app: &AppHandle<R>) {
    if let Err(err) = ensure_panel(app) {
        tracing::debug!(%err, "tray panel warm-up skipped");
    }
}

/// Logical fallback positioning used when a window is positioned manually.
#[allow(dead_code)]
fn logical_position(x: f64, y: f64) -> LogicalPosition<f64> {
    LogicalPosition::new(x, y)
}

#[allow(dead_code)]
fn logical_size(width: f64, height: f64) -> LogicalSize<f64> {
    LogicalSize::new(width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchor_conversion_handles_physical_and_logical_rects() {
        let physical = tauri::Rect {
            position: Position::Physical(PhysicalPosition::new(100, 20)),
            size: Size::Physical(PhysicalSize::new(24, 24)),
        };
        let a = anchor_physical(physical, 2.0);
        assert_eq!((a.x, a.y, a.width, a.height), (100.0, 20.0, 24.0, 24.0));

        let logical = tauri::Rect {
            position: Position::Logical(LogicalPosition::new(50.0, 10.0)),
            size: Size::Logical(LogicalSize::new(12.0, 12.0)),
        };
        let a = anchor_physical(logical, 2.0);
        assert_eq!((a.x, a.y, a.width, a.height), (100.0, 20.0, 24.0, 24.0));
    }

    #[test]
    fn non_zero_guards_against_degenerate_scale() {
        assert_eq!(non_zero(2.0, 1.0), 2.0);
        assert_eq!(non_zero(0.0, 1.0), 1.0);
        assert_eq!(non_zero(f64::NAN, 1.0), 1.0);
    }

    #[test]
    fn logical_helpers_keep_values() {
        assert_eq!(logical_position(1.0, 2.0), LogicalPosition::new(1.0, 2.0));
        assert_eq!(logical_size(3.0, 4.0), LogicalSize::new(3.0, 4.0));
    }
}
