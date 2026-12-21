//! Custom URL scheme handling.
//!
//! The app registers `mix-agent-desktop://`, which is the OAuth redirect target
//! for remote MCP servers. Without this listener the consent screen would hand
//! the code back to the OS and the flow would never complete.

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_deep_link::DeepLinkExt;

/// Mask an OAuth redirect URL for logs: keep the scheme/host/path (useful
/// for diagnosing a wrong redirect target) but drop the query, which holds
/// the single-use `code` and `state`.
fn mask_url(url: &str) -> String {
    match url.find('?') {
        Some(idx) => format!("{}?[redacted query]", &url[..idx]),
        None => url.to_string(),
    }
}

/// Parse `mix-agent-desktop://run/<uuid>` links emitted by the Live Activity.
/// Query/fragment suffixes are ignored because the run id alone selects the
/// destination; OAuth callbacks use other paths and return `None`.
fn parse_run_deep_link(url: &str) -> Option<uuid::Uuid> {
    let rest = url.strip_prefix("mix-agent-desktop://run/")?;
    let id = rest
        .split(['?', '#'])
        .next()
        .unwrap_or(rest)
        .trim_end_matches('/');
    uuid::Uuid::parse_str(id).ok()
}

async fn open_run_link<R: Runtime>(app: &AppHandle<R>, run_id: uuid::Uuid) {
    use tauri::Manager;
    let target = app
        .try_state::<crate::agent_status::AgentStatusState>()
        .and_then(|state| state.target_for_run(run_id));
    let target = match target {
        Some(target) => Some(target),
        None => lookup_run_target(app, run_id).await,
    };
    let target = target.unwrap_or_else(|| crate::agent_status::OpenTarget {
        run_id: Some(run_id.to_string()),
        ..crate::agent_status::OpenTarget::default()
    });
    tracing::info!(%run_id, "Live Activity deep link opened a run");
    crate::agent_status::open_target(app, target);
}

/// Resolve a Run that has already left the short-lived status snapshot by
/// reading its conversation metadata from storage.
async fn lookup_run_target<R: Runtime>(
    app: &AppHandle<R>,
    run_id: uuid::Uuid,
) -> Option<crate::agent_status::OpenTarget> {
    use tauri::Manager;
    let state = app.try_state::<crate::AppState>()?;
    let row: Option<(Option<String>, String, String)> = sqlx::query_as(
        "SELECT r.conversation_id, COALESCE(json_extract(c.data, '$.title'), ''), \
                COALESCE(json_extract(r.data, '$.mode'), 'chat') \
           FROM runs r LEFT JOIN conversations c ON c.id = r.conversation_id \
          WHERE r.id = ?",
    )
    .bind(run_id.to_string())
    .fetch_optional(state.storage.pool())
    .await
    .ok()
    .flatten();
    let (conversation_id, title, mode) = match row {
        Some(row) => row,
        None => {
            return Some(crate::agent_status::OpenTarget {
                run_id: Some(run_id.to_string()),
                ..crate::agent_status::OpenTarget::default()
            })
        }
    };
    Some(crate::agent_status::OpenTarget {
        run_id: Some(run_id.to_string()),
        conversation_id: conversation_id.filter(|id| !id.is_empty()),
        title: (!title.trim().is_empty()).then(|| title.trim().to_string()),
        mode: (!mode.trim().is_empty()).then(|| mode.trim().to_string()),
        approval_id: None,
        question_id: None,
    })
}

/// Handle one `mix-agent-desktop://` URL: either a Live Activity run link or
/// an OAuth redirect.
///
/// SECURITY: the OAuth URL carries the `code` (and `state`) in its query.
/// Never log or emit the raw URL — only the masked form from `mask_url` —
/// and never forward the query string to the renderer in a new field without
/// auditing every subscriber. The `mcp_oauth_complete` emit below keeps
/// sending the full URL only because existing renderer listeners parse it;
/// the ideal is a normalized URL (query stripped) plus a separate `code`
/// field, which would be a breaking change for those listeners.
async fn dispatch<R: Runtime>(app: &AppHandle<R>, url: &str) {
    if !url.starts_with("mix-agent-desktop://") {
        return;
    }
    if let Some(run_id) = parse_run_deep_link(url) {
        open_run_link(app, run_id).await;
        return;
    }
    let state = app.state::<crate::AppState>();
    if let Err(err) = crate::commands::mcp::complete_oauth_flow(&state, url).await {
        tracing::warn!(url = %mask_url(url), %err, "deep link did not complete an OAuth flow");
        return;
    }
    tracing::info!(url = %mask_url(url), "MCP OAuth callback handled");

    // Surface the result in the UI and republish the server's tools.
    // NOTE: the full URL (including `?code=…`) is still emitted for
    // back-compat with existing renderer listeners — see the SECURITY note on
    // `dispatch`. Do not add new subscribers that persist or forward it.
    use tauri::Emitter;
    let _ = app.emit("mcp_oauth_complete", url);
    // Returning from the browser used to leave the app hidden/minimised with
    // no visible result. Surface it first.
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<crate::AppState>();
        match mixd_mcp::hydrate_and_connect(
            &state.mcp,
            state.storage.as_ref(),
            Some(state.secrets.as_ref()),
        )
        .await
        {
            Ok(count) => {
                let _ = app.emit("mcp_tools_changed", count);
            }
            Err(err) => tracing::warn!(?err, "reconnect after OAuth failed"),
        }
    });
}

/// Subscribe to deep links and also drain the URL the app was launched with.
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        let handle = handle.clone();
        for url in event.urls() {
            let handle = handle.clone();
            let url = url.to_string();
            tauri::async_runtime::spawn(async move {
                dispatch(&handle, &url).await;
            });
        }
    });

    // Windows / Linux deliver the link as a CLI argument, which only shows up
    // via get_current() at startup.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        match handle.deep_link().get_current() {
            Ok(Some(urls)) => {
                for url in urls {
                    dispatch(&handle, url.as_str()).await;
                }
            }
            Ok(None) => {}
            Err(err) => tracing::warn!(?err, "could not read the launch deep link"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::parse_run_deep_link;

    #[test]
    fn parses_live_activity_run_links() {
        let id = uuid::Uuid::new_v4();
        assert_eq!(
            parse_run_deep_link(&format!("mix-agent-desktop://run/{id}")),
            Some(id)
        );
        assert_eq!(
            parse_run_deep_link(&format!("mix-agent-desktop://run/{id}/?source=activity")),
            Some(id)
        );
    }

    #[test]
    fn ignores_other_deep_links_and_invalid_ids() {
        assert_eq!(
            parse_run_deep_link("mix-agent-desktop://oauth/callback?code=abc"),
            None
        );
        assert_eq!(
            parse_run_deep_link("mix-agent-desktop://run/not-a-uuid"),
            None
        );
        assert_eq!(
            parse_run_deep_link("https://example.com/run/00000000-0000-0000-0000-000000000000"),
            None
        );
    }
}
