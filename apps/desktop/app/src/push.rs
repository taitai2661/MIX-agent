//! OS notifications.
//!
//! The point of these is not decoration: agent runs can take many minutes, so
//! the notification is how the user learns a run finished or needs an answer
//! while they are in another app.
//!
//! Notifications are owned by the Rust side and driven by the same status
//! event stream as the tray (`agent_status`), so the two surfaces cannot
//! disagree and the WebView no longer fires a second, duplicate notification.
//! Clicking a notification focuses the app; the pending navigation target is
//! consumed on the next window focus (the desktop notification plugin exposes
//! no click callback).

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_notification::NotificationExt;

/// Ask the OS to show a notification. Failures are logged, never fatal: a
/// missing notification must not take down a finished run.
///
/// Returns `true` only when a notification was actually shown. False means
/// the user is already looking at the app (any of its windows, including the
/// tray panel) or the platform rejected the notification.
pub fn notify<R: Runtime>(app: &AppHandle<R>, title: &str, body: &str) -> bool {
    let focused = app
        .webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false));
    if focused {
        return false;
    }
    if let Err(err) = app.notification().builder().title(title).body(body).show() {
        tracing::warn!(%err, title, "could not show a notification");
        return false;
    }
    true
}

/// Ask the OS for permission. Safe to call more than once.
pub fn request_permission<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_notification::NotificationExt;
        // Reading the state is not enough on macOS/Windows: the first call has
        // to actually request it or every notification is silently dropped.
        match handle.notification().request_permission() {
            Ok(state) => tracing::info!(?state, "notification permission"),
            Err(err) => tracing::warn!(%err, "could not request notification permission"),
        }
    });
}

/// Install notification support. The watcher itself lives in
/// `crate::agent_status` so tray updates and notifications share one loop.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    request_permission(app);
}

fn one_line(text: &str, max: usize) -> String {
    mixd_core::redact::truncate(text, max)
}

fn brand_headline(language: &str, suffix_ja: &str, suffix_en: &str) -> String {
    if language == "ja" {
        format!("MIX-agent — {suffix_ja}")
    } else {
        format!("MIX-agent — {suffix_en}")
    }
}

pub fn approval_requested(language: &str, thread: &str, tool: &str) -> (String, String) {
    let title = brand_headline(language, "承認待ち", "Approval needed");
    let body = if language == "ja" {
        format!("「{thread}」が `{tool}` の実行許可を求めています")
    } else {
        format!("“{thread}” is asking to run `{tool}`")
    };
    (title, one_line(&body, 180))
}

pub fn question_requested(language: &str, thread: &str, question: &str) -> (String, String) {
    let title = brand_headline(language, "質問があります", "Question from the agent");
    let body = if language == "ja" {
        format!("「{thread}」: {question}")
    } else {
        format!("“{thread}”: {question}")
    };
    (title, one_line(&body, 180))
}

pub fn budget_requested(language: &str, thread: &str) -> (String, String) {
    let title = brand_headline(language, "予算延長待ち", "Budget extension needed");
    let body = if language == "ja" {
        format!("「{thread}」が実行を続けるために予算の延長を求めています")
    } else {
        format!("“{thread}” needs a budget extension to keep going")
    };
    (title, body)
}

pub fn run_completed(language: &str, thread: &str, summary: &str) -> (String, String) {
    let title = brand_headline(language, "実行が完了しました", "Run completed");
    let summary = summary.trim();
    let body = if language == "ja" {
        if summary.is_empty() {
            format!("「{thread}」が完了しました")
        } else {
            format!("「{thread}」: {summary}")
        }
    } else if summary.is_empty() {
        format!("“{thread}” finished")
    } else {
        format!("“{thread}”: {summary}")
    };
    (title, one_line(&body, 180))
}

pub fn run_failed(language: &str, thread: &str, error: &str) -> (String, String) {
    let title = brand_headline(language, "実行が失敗しました", "Run failed");
    let error = error.trim();
    let body = if error.is_empty() {
        if language == "ja" {
            format!("「{thread}」が失敗しました")
        } else {
            format!("“{thread}” failed")
        }
    } else if language == "ja" {
        format!("「{thread}」: {error}")
    } else {
        format!("“{thread}”: {error}")
    };
    (title, one_line(&body, 180))
}

/// Keep notifications to one readable line.
///
/// Canonical implementation now lives in `mixd_core::redact::truncate`; this
/// alias stays so existing tests keep compiling while callers migrate.
#[allow(dead_code)]
fn truncate(text: &str, max: usize) -> String {
    mixd_core::redact::truncate(text, max)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapses_whitespace() {
        assert_eq!(truncate("a\n\n  b\tc", 100), "a b c");
    }

    #[test]
    fn short_text_is_untouched() {
        assert_eq!(truncate("done", 100), "done");
    }

    #[test]
    fn long_text_is_truncated_with_an_ellipsis() {
        let out = truncate(&"x".repeat(50), 10);
        assert_eq!(out.chars().count(), 10);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn truncation_does_not_split_a_char() {
        let out = truncate(&"日本語テキスト".repeat(10), 5);
        assert!(out.ends_with('…'));
        // Valid UTF-8 with no replacement character.
        assert!(!out.contains('\u{FFFD}'));
    }

    #[test]
    fn formats_notifications_in_both_languages() {
        let (title, body) = approval_requested("ja", "テスト修正", "terminal");
        assert_eq!(title, "MIX-agent — 承認待ち");
        assert!(body.contains("テスト修正"));
        assert!(body.contains("`terminal`"));

        let (title, body) = approval_requested("en", "Fix tests", "terminal");
        assert_eq!(title, "MIX-agent — Approval needed");
        assert!(body.contains("Fix tests"));
        assert!(body.contains("`terminal`"));

        let (_, body) = run_completed("en", "Fix tests", "All green");
        assert_eq!(body, "“Fix tests”: All green");

        let (_, body) = run_failed("ja", "修正", "timeout");
        assert_eq!(body, "「修正」: timeout");
    }

    #[test]
    fn notification_bodies_stay_on_one_line() {
        let (_, body) = run_completed("en", "Thread", "line one\nline two");
        assert!(!body.contains('\n'));
    }
}
