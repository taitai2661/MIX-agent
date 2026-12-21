//! System tray icon, status badges and the agent activity menu.
//!
//! The tray is the app's always-visible surface: the window is routinely
//! hidden while long coding Runs continue, so this is where the user checks
//! "is it working, and on what?" without restoring the main window. The data
//! comes from one [`mixd_core::agent_status::AgentStatusSnapshot`], maintained
//! by `crate::agent_status`, so the tray, the popover panel, desktop
//! notifications and the in-app indicators can never disagree.

use chrono::{DateTime, Utc};
use mixd_core::agent_status::{AgentPhase, AgentRunProgress, AgentStatusSnapshot};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::tray_icons::{status_icon, uses_template_icons, TrayIconState};

pub const EVT_SHOW: &str = "tray://show";
pub const EVT_NEW_WINDOW: &str = "tray://new-window";
pub const EVT_QUIT: &str = "tray://quit";
pub const EVT_OPEN_PANEL: &str = "tray://open-panel";

const MENU_RUN_OPEN: &str = "run-open:";
const MENU_RUN_STOP: &str = "run-stop:";
const MAX_ACTIVE_IN_MENU: usize = 6;
const MAX_RECENT_IN_MENU: usize = 4;

fn ja(language: &str) -> bool {
    language == "ja"
}

fn one_line(text: &str, max: usize) -> String {
    mixd_core::redact::truncate(text, max)
}

fn mode_label(mode: &str, language: &str) -> String {
    match (mode, ja(language)) {
        ("agent", true) => "エージェント".to_string(),
        ("agent", false) => "Agent".to_string(),
        ("plan", true) => "計画".to_string(),
        ("plan", false) => "Plan".to_string(),
        ("thinking", true) => "思考".to_string(),
        ("thinking", false) => "Thinking".to_string(),
        ("chat", true) => "チャット".to_string(),
        ("chat", false) => "Chat".to_string(),
        ("", _) => String::new(),
        (other, _) => other.to_string(),
    }
}

pub(crate) fn phase_label(phase: AgentPhase, current_tool: Option<&str>, language: &str) -> String {
    match (phase, ja(language)) {
        (AgentPhase::Queued, true) => "待機中".to_string(),
        (AgentPhase::Queued, false) => "Queued".to_string(),
        (AgentPhase::Thinking, true) => "考え中".to_string(),
        (AgentPhase::Thinking, false) => "Thinking".to_string(),
        (AgentPhase::Generating, true) => "応答を生成中".to_string(),
        (AgentPhase::Generating, false) => "Writing reply".to_string(),
        (AgentPhase::RunningTool, true) => match current_tool {
            Some(tool) => format!("{tool} を実行中"),
            None => "ツールを実行中".to_string(),
        },
        (AgentPhase::RunningTool, false) => match current_tool {
            Some(tool) => format!("Running {tool}"),
            None => "Running a tool".to_string(),
        },
        (AgentPhase::WaitingApproval, true) => "承認待ち".to_string(),
        (AgentPhase::WaitingApproval, false) => "Approval needed".to_string(),
        (AgentPhase::WaitingQuestion, true) => "質問があります".to_string(),
        (AgentPhase::WaitingQuestion, false) => "Question waiting".to_string(),
        (AgentPhase::BudgetExtensionPending, true) => "予算延長待ち".to_string(),
        (AgentPhase::BudgetExtensionPending, false) => "Budget extension needed".to_string(),
        (AgentPhase::Completed, true) => "完了".to_string(),
        (AgentPhase::Completed, false) => "Completed".to_string(),
        (AgentPhase::Failed, true) => "失敗".to_string(),
        (AgentPhase::Failed, false) => "Failed".to_string(),
        (AgentPhase::Cancelled, true) => "停止".to_string(),
        (AgentPhase::Cancelled, false) => "Stopped".to_string(),
        (AgentPhase::Interrupted, true) => "中断".to_string(),
        (AgentPhase::Interrupted, false) => "Interrupted".to_string(),
    }
}

fn glyph(phase: AgentPhase) -> &'static str {
    match phase {
        AgentPhase::WaitingApproval
        | AgentPhase::WaitingQuestion
        | AgentPhase::BudgetExtensionPending => "⚠",
        AgentPhase::Completed => "✓",
        AgentPhase::Failed => "✕",
        AgentPhase::Cancelled | AgentPhase::Interrupted => "■",
        AgentPhase::Queued => "○",
        _ => "●",
    }
}

fn relative_ago(when: DateTime<Utc>, now: DateTime<Utc>, language: &str) -> String {
    let seconds = now.signed_duration_since(when).num_seconds().max(0);
    if seconds < 60 {
        return if ja(language) {
            "たった今".to_string()
        } else {
            "just now".to_string()
        };
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return if ja(language) {
            format!("{minutes}分前")
        } else {
            format!("{minutes}m ago")
        };
    }
    let hours = minutes / 60;
    if ja(language) {
        format!("{hours}時間前")
    } else {
        format!("{hours}h ago")
    }
}

fn remaining_label(expires: DateTime<Utc>, now: DateTime<Utc>, language: &str) -> String {
    let seconds = expires.signed_duration_since(now).num_seconds();
    if seconds <= 0 {
        return if ja(language) {
            "期限切れ".to_string()
        } else {
            "expired".to_string()
        };
    }
    if seconds < 60 {
        return if ja(language) {
            format!("残り{seconds}秒")
        } else {
            format!("{seconds}s left")
        };
    }
    let minutes = seconds / 60;
    if ja(language) {
        format!("残り{minutes}分")
    } else {
        format!("{minutes}m left")
    }
}

pub(crate) fn activity_detail(
    run: &AgentRunProgress,
    language: &str,
    now: DateTime<Utc>,
) -> String {
    match run.phase {
        AgentPhase::WaitingApproval => {
            if let Some(prompt) = &run.pending_approval {
                let mut parts = Vec::new();
                if ja(language) {
                    parts.push(format!("ツール: {}", prompt.tool_name));
                } else {
                    parts.push(format!("Tool: {}", prompt.tool_name));
                }
                if prompt.risk.as_ref().is_some_and(|risk| risk.is_dangerous()) {
                    parts.push(if ja(language) {
                        "危険なコマンド".to_string()
                    } else {
                        "Dangerous command".to_string()
                    });
                }
                if let Some(expires) = prompt.expires_at {
                    parts.push(remaining_label(expires, now, language));
                }
                parts.join(" · ")
            } else if ja(language) {
                "許可を待っています".to_string()
            } else {
                "Waiting for permission".to_string()
            }
        }
        AgentPhase::WaitingQuestion => match &run.pending_question {
            Some(prompt) => one_line(&prompt.question, 72),
            None => {
                if ja(language) {
                    "回答を待っています".to_string()
                } else {
                    "Waiting for an answer".to_string()
                }
            }
        },
        AgentPhase::BudgetExtensionPending => match &run.budget_reason {
            Some(reason) if !reason.trim().is_empty() => one_line(reason, 72),
            _ => {
                if ja(language) {
                    "延長の承認を待っています".to_string()
                } else {
                    "Waiting for a budget decision".to_string()
                }
            }
        },
        AgentPhase::Failed => run
            .last_error
            .as_deref()
            .map(|error| one_line(error, 84))
            .unwrap_or_else(|| {
                if ja(language) {
                    "失敗しました".to_string()
                } else {
                    "The run failed".to_string()
                }
            }),
        AgentPhase::Completed => run
            .summary
            .as_deref()
            .filter(|summary| !summary.trim().is_empty())
            .map(|summary| one_line(summary, 84))
            .unwrap_or_else(|| {
                if ja(language) {
                    "完了しました".to_string()
                } else {
                    "Finished".to_string()
                }
            }),
        AgentPhase::Cancelled => {
            let at = run.finished_at.unwrap_or(run.updated_at);
            if ja(language) {
                format!("{} に停止", relative_ago(at, now, language))
            } else {
                format!("Stopped {}", relative_ago(at, now, language))
            }
        }
        AgentPhase::Interrupted => {
            let at = run.finished_at.unwrap_or(run.updated_at);
            if ja(language) {
                format!("{} に中断", relative_ago(at, now, language))
            } else {
                format!("Interrupted {}", relative_ago(at, now, language))
            }
        }
        _ => {
            let mut parts = Vec::new();
            if run.phase == AgentPhase::RunningTool {
                if let Some(tool) = &run.current_tool {
                    parts.push(if ja(language) {
                        format!("ツール: {tool}")
                    } else {
                        format!("Tool: {tool}")
                    });
                }
            }
            if let Some(todo) = run.current_todo() {
                parts.push(format!("Todo: {}", one_line(&todo.content, 48)));
            }
            if parts.is_empty() {
                if let Some(model) = &run.model_id {
                    if ja(language) {
                        format!("モデル: {model}")
                    } else {
                        format!("Model: {model}")
                    }
                } else {
                    String::new()
                }
            } else {
                parts.join(" · ")
            }
        }
    }
}

fn progress_line(run: &AgentRunProgress, language: &str) -> String {
    let mut parts = Vec::new();
    let mode = mode_label(&run.mode, language);
    if !mode.is_empty() {
        parts.push(mode);
    }
    if run.step_count > 0 {
        parts.push(if ja(language) {
            format!("ステップ {}", run.step_count)
        } else {
            format!("step {}", run.step_count)
        });
    }
    let total = run.todo_total();
    if total > 0 {
        parts.push(format!("Todo {}/{}", run.todo_done(), total));
    }
    if run.total_tokens() > 0 {
        parts.push(format!("{} tok", run.total_tokens()));
    }
    parts.join(" · ")
}

fn summary_header(snapshot: &AgentStatusSnapshot, language: &str) -> String {
    if snapshot.running_count == 0 && snapshot.attention_count == 0 {
        return if snapshot.recent_count == 0 {
            if ja(language) {
                "エージェント: 待機中".to_string()
            } else {
                "Agents: idle".to_string()
            }
        } else if ja(language) {
            format!(
                "エージェント: 待機中 · 最近の完了 {}",
                snapshot.recent_count
            )
        } else {
            format!("Agents: idle · {} recently finished", snapshot.recent_count)
        };
    }
    let mut parts = Vec::new();
    if snapshot.running_count > 0 {
        parts.push(if ja(language) {
            format!("実行中 {}", snapshot.running_count)
        } else {
            format!("{} running", snapshot.running_count)
        });
    }
    if snapshot.attention_count > 0 {
        parts.push(if ja(language) {
            format!("要対応 {}", snapshot.attention_count)
        } else {
            format!("{} need attention", snapshot.attention_count)
        });
    }
    if ja(language) {
        format!("エージェント: {}", parts.join(" · "))
    } else {
        format!("Agents: {}", parts.join(" · "))
    }
}

/// Single-line tooltip shared with the OS hover text.
pub fn tooltip_text(snapshot: &AgentStatusSnapshot, language: &str) -> String {
    let mut text = format!("MIX-agent — {}", summary_header(snapshot, language));
    let focus = snapshot
        .runs
        .iter()
        .find(|run| run.phase.needs_attention())
        .or_else(|| snapshot.runs.first());
    if let Some(run) = focus {
        let label = phase_label(run.phase, run.current_tool.as_deref(), language);
        let title = display_title_plain(run, language);
        let line = format!("{label} — {title}");
        text.push_str(" — ");
        text.push_str(&line);
    }
    one_line(&text, 120)
}

pub(crate) fn display_title_plain(run: &AgentRunProgress, language: &str) -> String {
    let title = run.title.trim();
    if title.is_empty() {
        if ja(language) {
            "無題のスレッド".to_string()
        } else {
            "Untitled thread".to_string()
        }
    } else {
        one_line(title, 48)
    }
}

fn disabled_item<R: Runtime>(
    app: &AppHandle<R>,
    id: String,
    text: String,
) -> tauri::Result<MenuItem<R>> {
    MenuItem::with_id(app, id, text, false, None::<&str>)
}

fn action_item<R: Runtime>(
    app: &AppHandle<R>,
    id: String,
    text: String,
) -> tauri::Result<MenuItem<R>> {
    MenuItem::with_id(app, id, text, true, None::<&str>)
}

fn build_menu<R: Runtime>(
    app: &AppHandle<R>,
    snapshot: &AgentStatusSnapshot,
    language: &str,
) -> tauri::Result<(Menu<R>, String)> {
    let now = Utc::now();
    let mut signature = String::new();
    let menu = Menu::new(app)?;
    let mut next_info_id = 0usize;
    let mut info_id = || {
        let id = format!("tray-info-{next_info_id}");
        next_info_id += 1;
        id
    };

    let header = disabled_item(app, info_id(), summary_header(snapshot, language))?;
    signature.push_str(&format!("H:{}\n", header.text()?));
    menu.append(&header)?;

    if snapshot.runs.is_empty() && snapshot.recent.is_empty() {
        let idle = disabled_item(
            app,
            info_id(),
            if ja(language) {
                "実行中のエージェントはありません".to_string()
            } else {
                "No agents are running".to_string()
            },
        )?;
        signature.push_str(&format!("I:{}\n", idle.text()?));
        menu.append(&idle)?;
    }

    for (index, run) in snapshot.runs.iter().take(MAX_ACTIVE_IN_MENU).enumerate() {
        let glyph = glyph(run.phase);
        let label = format!(
            "{glyph} {} — {}",
            phase_label(run.phase, run.current_tool.as_deref(), language),
            display_title_plain(run, language)
        );
        signature.push_str(&format!("R{index}:{label}\n"));

        let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<R>>> = Vec::new();
        let progress = progress_line(run, language);
        if !progress.is_empty() {
            let item = disabled_item(app, info_id(), progress)?;
            signature.push_str(&format!("p:{}\n", item.text()?));
            items.push(Box::new(item));
        }
        let detail = activity_detail(run, language, now);
        if !detail.is_empty() {
            let item = disabled_item(app, info_id(), detail)?;
            signature.push_str(&format!("d:{}\n", item.text()?));
            items.push(Box::new(item));
        }
        let open_label = match run.phase {
            AgentPhase::WaitingApproval => {
                if ja(language) {
                    "開いて確認…".to_string()
                } else {
                    "Open to review…".to_string()
                }
            }
            AgentPhase::WaitingQuestion => {
                if ja(language) {
                    "開いて答える…".to_string()
                } else {
                    "Open to answer…".to_string()
                }
            }
            AgentPhase::BudgetExtensionPending => {
                if ja(language) {
                    "開いて判断…".to_string()
                } else {
                    "Open to decide…".to_string()
                }
            }
            _ => {
                if ja(language) {
                    "開く".to_string()
                } else {
                    "Open".to_string()
                }
            }
        };
        let open = action_item(app, format!("{MENU_RUN_OPEN}{}", run.run_id), open_label)?;
        signature.push_str(&format!("o:{}\n", open.text()?));
        items.push(Box::new(open));
        let stop = action_item(
            app,
            format!("{MENU_RUN_STOP}{}", run.run_id),
            if ja(language) {
                "停止".to_string()
            } else {
                "Stop".to_string()
            },
        )?;
        signature.push_str(&format!("s:{}\n", stop.text()?));
        items.push(Box::new(stop));

        let submenu =
            Submenu::with_id(app, format!("tray-run:{index}:{}", run.run_id), label, true)?;
        for item in &items {
            submenu.append(item.as_ref())?;
        }
        menu.append(&submenu)?;
    }

    if snapshot.runs.len() > MAX_ACTIVE_IN_MENU {
        let more = disabled_item(
            app,
            info_id(),
            if ja(language) {
                format!(
                    "他 {} 件の実行中エージェント（開くとすべて表示）",
                    snapshot.runs.len() - MAX_ACTIVE_IN_MENU
                )
            } else {
                format!(
                    "and {} more running (open the app to see all)",
                    snapshot.runs.len() - MAX_ACTIVE_IN_MENU
                )
            },
        )?;
        signature.push_str(&format!("m:{}\n", more.text()?));
        menu.append(&more)?;
    }

    if !snapshot.recent.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        let recent_header = disabled_item(
            app,
            info_id(),
            if ja(language) {
                "最近の実行".to_string()
            } else {
                "Recent runs".to_string()
            },
        )?;
        signature.push_str(&format!("rh:{}\n", recent_header.text()?));
        menu.append(&recent_header)?;

        for (index, run) in snapshot.recent.iter().take(MAX_RECENT_IN_MENU).enumerate() {
            let finished = run.finished_at.unwrap_or(run.updated_at);
            let label = format!(
                "{} {} — {} ({})",
                glyph(run.phase),
                phase_label(run.phase, None, language),
                display_title_plain(run, language),
                relative_ago(finished, now, language)
            );
            signature.push_str(&format!("F{index}:{label}\n"));
            let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<R>>> = Vec::new();
            let detail = activity_detail(run, language, now);
            if !detail.is_empty() {
                let item = disabled_item(app, info_id(), detail)?;
                signature.push_str(&format!("fd:{}\n", item.text()?));
                items.push(Box::new(item));
            }
            let open = action_item(
                app,
                format!("{MENU_RUN_OPEN}{}", run.run_id),
                if ja(language) {
                    "開く".to_string()
                } else {
                    "Open".to_string()
                },
            )?;
            signature.push_str(&format!("fo:{}\n", open.text()?));
            items.push(Box::new(open));
            let submenu = Submenu::with_id(
                app,
                format!("tray-recent:{index}:{}", run.run_id),
                label,
                true,
            )?;
            for item in &items {
                submenu.append(item.as_ref())?;
            }
            menu.append(&submenu)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let panel = action_item(
        app,
        EVT_OPEN_PANEL.to_string(),
        if ja(language) {
            "エージェント状況を開く".to_string()
        } else {
            "Open agent status".to_string()
        },
    )?;
    let show = action_item(
        app,
        EVT_SHOW.to_string(),
        if ja(language) {
            "MIX-agent を開く".to_string()
        } else {
            "Open MIX-agent".to_string()
        },
    )?;
    let new_window = action_item(
        app,
        EVT_NEW_WINDOW.to_string(),
        if ja(language) {
            "新しいウィンドウ".to_string()
        } else {
            "New Window".to_string()
        },
    )?;
    let quit = action_item(
        app,
        EVT_QUIT.to_string(),
        if ja(language) {
            "終了".to_string()
        } else {
            "Quit".to_string()
        },
    )?;
    for item in [&panel, &show, &new_window, &quit] {
        menu.append(item)?;
    }
    Ok((menu, signature))
}

fn owned_icon(image: &tauri::image::Image<'_>) -> tauri::image::Image<'static> {
    tauri::image::Image::new_owned(image.rgba().to_vec(), image.width(), image.height())
}

fn initial_icon<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::image::Image<'static>> {
    status_icon(TrayIconState::Idle).or_else(|| app.default_window_icon().map(owned_icon))
}

pub fn install<R: Runtime>(app: &AppHandle<R>, language: &str) -> tauri::Result<()> {
    let empty = AgentStatusSnapshot::default();
    let (menu, _) = build_menu(app, &empty, language)?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(tooltip_text(&empty, language))
        .menu(&menu)
        // Left click toggles the agent status popover; the full menu stays on
        // right click (the convention on all three desktop platforms). On
        // Linux AppIndicator never delivers left clicks, so the first menu
        // item opens the same panel.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                let app = tray.app_handle();
                crate::tray_panel::toggle(app, Some(rect));
            }
        });
    if let Some(icon) = initial_icon(app) {
        builder = builder.icon(icon);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(uses_template_icons());
    }
    builder.build(app)?;
    if let Some(state) = app.try_state::<crate::agent_status::AgentStatusState>() {
        state.set_tray_menu_signature(String::new());
    }
    Ok(())
}

fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if let Some(raw) = id.strip_prefix(MENU_RUN_OPEN) {
        if let Ok(run_id) = uuid::Uuid::parse_str(raw) {
            let target = app
                .try_state::<crate::agent_status::AgentStatusState>()
                .and_then(|state| state.target_for_run(run_id));
            match target {
                Some(target) => crate::agent_status::open_target(app, target),
                None => crate::agent_status::open_main_window(app, None),
            }
        }
        return;
    }
    if let Some(raw) = id.strip_prefix(MENU_RUN_STOP) {
        if let Ok(run_id) = uuid::Uuid::parse_str(raw) {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<crate::AppState>();
                if let Err(err) =
                    crate::commands::runs::cancel_run_by_id(&state, &run_id.to_string()).await
                {
                    tracing::warn!(%err, %run_id, "tray stop failed");
                }
            });
        }
        return;
    }
    match id {
        EVT_SHOW => crate::agent_status::open_main_window(app, None),
        EVT_NEW_WINDOW => {
            if let Err(err) = crate::window::open(app) {
                tracing::warn!(%err, "could not open a new window from the tray");
            }
        }
        EVT_OPEN_PANEL => crate::tray_panel::show(app, None),
        // Route through the same guard as Cmd+Q: a live Run must be
        // confirmed before the tray tears the process down.
        EVT_QUIT => crate::request_quit(app),
        _ => {}
    }
}

/// Re-render the tray from a fresh snapshot.
///
/// Icon, title, tooltip, menu and taskbar/dock badge are all derived from the
/// same snapshot. The native menu is only replaced when its rendered text
/// changes, because rebuilding an open menu can dismiss it.
pub fn render<R: Runtime>(app: &AppHandle<R>, snapshot: &AgentStatusSnapshot, language: &str) {
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };

    let icon_state = if snapshot.attention_count > 0 {
        TrayIconState::Attention
    } else if snapshot.running_count > 0 {
        TrayIconState::Running
    } else {
        TrayIconState::Idle
    };
    if let Some(icon) =
        status_icon(icon_state).or_else(|| app.default_window_icon().map(owned_icon))
    {
        let _ = tray.set_icon_with_as_template(Some(icon), uses_template_icons());
    }

    #[cfg(target_os = "macos")]
    {
        let mut parts = Vec::new();
        if snapshot.attention_count > 0 {
            parts.push(format!("⚠ {}", snapshot.attention_count));
        }
        if snapshot.running_count > 0 {
            parts.push(format!("● {}", snapshot.running_count));
        }
        let title = if parts.is_empty() {
            None
        } else {
            Some(parts.join("  "))
        };
        let _ = tray.set_title(title);
    }

    let _ = tray.set_tooltip(Some(tooltip_text(snapshot, language)));

    if let Ok((menu, signature)) = build_menu(app, snapshot, language) {
        let changed = app
            .try_state::<crate::agent_status::AgentStatusState>()
            .map(|state| state.tray_menu_signature_changed(&signature))
            .unwrap_or(true);
        if changed {
            if let Err(err) = tray.set_menu(Some(menu)) {
                tracing::warn!(%err, "could not update the tray menu");
            }
        }
    }

    // Mirror the state into the dock / taskbar where the platform supports it.
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(not(target_os = "windows"))]
        {
            let badge = if snapshot.attention_count > 0 {
                Some(snapshot.attention_count as i64)
            } else if snapshot.running_count > 0 {
                Some(snapshot.running_count as i64)
            } else {
                None
            };
            let _ = window.set_badge_count(badge);
        }
        #[cfg(target_os = "windows")]
        {
            let overlay = if icon_state == TrayIconState::Idle {
                None
            } else {
                status_icon(icon_state)
            };
            let _ = window.set_overlay_icon(overlay);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use mixd_core::agent_status::{ApprovalPromptInfo, RiskInfo, TodoItemInfo};
    use uuid::Uuid;

    fn sample_run(phase: AgentPhase) -> AgentRunProgress {
        AgentRunProgress {
            run_id: Uuid::new_v4(),
            conversation_id: Some(Uuid::new_v4()),
            title: "Fix failing tests".into(),
            mode: "agent".into(),
            phase,
            updated_at: Utc::now(),
            ..Default::default()
        }
    }

    #[test]
    fn labels_follow_phase_and_language() {
        assert_eq!(phase_label(AgentPhase::Thinking, None, "ja"), "考え中");
        assert_eq!(phase_label(AgentPhase::Thinking, None, "en"), "Thinking");
        assert_eq!(
            phase_label(AgentPhase::RunningTool, Some("edit"), "ja"),
            "edit を実行中"
        );
        assert_eq!(
            phase_label(AgentPhase::RunningTool, Some("edit"), "en"),
            "Running edit"
        );
        assert_eq!(glyph(AgentPhase::WaitingApproval), "⚠");
        assert_eq!(glyph(AgentPhase::Completed), "✓");
    }

    #[test]
    fn header_counts_running_and_attention() {
        let mut snap = AgentStatusSnapshot::default();
        assert_eq!(summary_header(&snap, "ja"), "エージェント: 待機中");
        assert_eq!(summary_header(&snap, "en"), "Agents: idle");
        snap.running_count = 2;
        snap.attention_count = 1;
        assert_eq!(
            summary_header(&snap, "ja"),
            "エージェント: 実行中 2 · 要対応 1"
        );
        assert_eq!(
            summary_header(&snap, "en"),
            "Agents: 2 running · 1 need attention"
        );
        snap.running_count = 0;
        snap.attention_count = 0;
        snap.recent_count = 2;
        assert_eq!(
            summary_header(&snap, "ja"),
            "エージェント: 待機中 · 最近の完了 2"
        );
    }

    #[test]
    fn approval_detail_names_tool_risk_and_deadline() {
        let now = Utc::now();
        let mut run = sample_run(AgentPhase::WaitingApproval);
        run.pending_approval = Some(ApprovalPromptInfo {
            approval_id: "a1".into(),
            tool_call_id: "t1".into(),
            tool_name: "terminal".into(),
            arguments: serde_json::json!({}),
            expires_at: Some(now + Duration::minutes(12)),
            risk: Some(RiskInfo {
                level: "dangerous".into(),
                reasons: Vec::new(),
            }),
            requested_at: Some(now),
        });
        let ja_detail = activity_detail(&run, "ja", now);
        assert!(ja_detail.contains("terminal"));
        assert!(ja_detail.contains("危険なコマンド"));
        assert!(ja_detail.contains("残り"));
        let en_detail = activity_detail(&run, "en", now);
        assert!(en_detail.contains("Dangerous command"));
    }

    #[test]
    fn progress_line_summarises_steps_todos_and_tokens() {
        let mut run = sample_run(AgentPhase::RunningTool);
        run.step_count = 3;
        run.todos = vec![
            TodoItemInfo {
                id: "1".into(),
                content: "Read".into(),
                status: "completed".into(),
            },
            TodoItemInfo {
                id: "2".into(),
                content: "Edit".into(),
                status: "in_progress".into(),
            },
        ];
        run.input_tokens = 1200;
        run.output_tokens = 300;
        let line = progress_line(&run, "ja");
        assert!(line.contains("エージェント"));
        assert!(line.contains("ステップ 3"));
        assert!(line.contains("Todo 1/2"));
        assert!(line.contains("1500 tok"));
    }

    #[test]
    fn tooltip_is_single_line_and_bounded() {
        let mut snap = AgentStatusSnapshot::default();
        let mut run = sample_run(AgentPhase::WaitingApproval);
        run.title = "A very long thread title ".repeat(10);
        snap.runs.push(run);
        snap.attention_count = 1;
        let tip = tooltip_text(&snap, "ja");
        assert!(!tip.contains('\n'));
        assert!(tip.contains("承認待ち"));
        assert!(tip.chars().count() <= 120);
    }

    #[test]
    fn relative_time_labels() {
        let now = Utc::now();
        assert_eq!(
            relative_ago(now - Duration::seconds(10), now, "ja"),
            "たった今"
        );
        assert_eq!(relative_ago(now - Duration::minutes(5), now, "ja"), "5分前");
        assert_eq!(
            relative_ago(now - Duration::minutes(5), now, "en"),
            "5m ago"
        );
        assert_eq!(
            remaining_label(now + Duration::minutes(3), now, "en"),
            "3m left"
        );
        assert_eq!(
            remaining_label(now - Duration::seconds(1), now, "ja"),
            "期限切れ"
        );
    }
}
