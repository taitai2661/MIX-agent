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

/// Handle one `mix-agent-desktop://` URL, if it is an OAuth redirect.
///
/// SECURITY: the URL carries the OAuth `code` (and `state`) in its query.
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
